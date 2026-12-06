import fs from 'node:fs';
import path from 'node:path';
import { sleep, logInfo } from '../utils/helpers.js';
import { redactUrl, redactReport } from '../security/redaction.js';
import { auditAndSanitizeReport } from '../security/prompt-injection.js';
import {
  validateResolvedTargetUrl,
  validateTargetUrl,
  isPrivateHost,
} from '../security/url-guard.js';
import { InspectorError, UsageError } from '../errors/errors.js';
import { DEFAULTS, SCHEMA_VERSION, TOOL_NAME, TOOL_VERSION } from '../config/constants.js';
import { makeProbeConfig, inPageProbe } from '../probes/dom-probe.js';
import { evaluate } from '../cdp/client.js';
import {
  attachCaptureHandlers,
  preparePage,
  waitForLoad,
  waitForSelector,
  waitForNetworkIdle,
} from '../cdp/capture.js';
import {
  installPerformanceObservers,
  collectPerformance,
  collectCookies,
  collectA11y,
  collectFrameTree,
  takeScreenshot,
} from '../cdp/collectors.js';
import { cleanupDomRefs, performInteractions } from '../interactions/runner.js';
import { sanitizeOptionsForReport } from '../reporting/views.js';
import { formatInteractiveTreeText } from '../reporting/formatters.js';
import type { CdpClient } from '../cdp/client.js';

async function waitForInteractiveLogin(
  cdp: CdpClient,
  targetUrl: URL,
  state: any,
  options: any,
  warnings: string[],
): Promise<void> {
  process.stderr.write(
    `[agentsEye] Please log in to your account in the opened browser window. Waiting for session...\n`,
  );
  logInfo(options, 'Interactive login active: waiting for user session...');

  // Let initial client-side SPA redirects to the login screen settle before capturing baseline.
  await waitForNetworkIdle(state, options).catch(() => {});
  await sleep(1_500, options.signal);

  const loginPageUrlRaw = await evaluate(cdp, 'location.href', options).catch(() =>
    targetUrl.toString(),
  );
  const loginPageUrl = String(loginPageUrlRaw || targetUrl.toString());

  const readTargetCookies = async (
    urls: string[],
  ): Promise<Map<string, { name: string; value: string }>> => {
    const sameOriginUrls = urls.filter((raw) => {
      try {
        return Boolean(raw) && new URL(raw).origin === targetUrl.origin;
      } catch {
        return false;
      }
    });
    const queryUrls = [...new Set(sameOriginUrls)];
    const res = await cdp
      .send(
        'Network.getCookies',
        { urls: queryUrls.length ? queryUrls : [targetUrl.toString()] },
        { timeoutMs: options.timeoutMs, signal: options.signal },
      )
      .catch(() => ({ cookies: [] }));
    const map = new Map<string, { name: string; value: string }>();
    for (const c of res?.cookies ?? []) {
      if (c && typeof c.name === 'string') {
        const key = `${c.domain ?? ''}|${c.path ?? ''}|${c.name}`;
        map.set(key, { name: c.name, value: String(c.value ?? '') });
      }
    }
    return map;
  };

  const readTargetStorage = async (): Promise<Map<string, string>> => {
    const res = await evaluate(
      cdp,
      `(() => {
        try {
          if (location.origin !== ${JSON.stringify(targetUrl.origin)}) return [];
          const entries = [];
          try {
            for (let i = 0; i < localStorage.length; i += 1) {
              const k = localStorage.key(i);
              if (k != null) entries.push(['local:' + k, String(localStorage.getItem(k) ?? '')]);
            }
          } catch {}
          try {
            for (let i = 0; i < sessionStorage.length; i += 1) {
              const k = sessionStorage.key(i);
              if (k != null) entries.push(['session:' + k, String(sessionStorage.getItem(k) ?? '')]);
            }
          } catch {}
          return entries;
        } catch { return []; }
      })()`,
      options,
    ).catch(() => []);
    const map = new Map<string, string>();
    if (Array.isArray(res)) {
      for (const item of res) {
        if (Array.isArray(item) && typeof item[0] === 'string') {
          map.set(item[0], String(item[1] ?? ''));
        }
      }
    }
    return map;
  };

  const hasActivePasswordInput = async (): Promise<boolean> => {
    const res = await evaluate(
      cdp,
      `(() => {
        try {
          const inputs = document.querySelectorAll('input[type="password"]');
          for (const el of inputs) {
            if (el.disabled || el.hidden) continue;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          }
          return false;
        } catch { return false; }
      })()`,
      options,
    ).catch(() => false);
    return Boolean(res);
  };

  const baselineCookies = await readTargetCookies([loginPageUrl, targetUrl.toString()]);
  const baselineStorage = await readTargetStorage();

  const startTime = Date.now();
  const timeoutMs = options.loginTimeoutMs ?? options.timeoutMs;
  let done = false;
  let manualEnter = false;

  const stdin = process.stdin;
  let onData: ((chunk: Buffer) => void) | undefined;
  if (stdin && typeof stdin.on === 'function' && !stdin.destroyed && !stdin.readableEnded) {
    onData = (chunk: Buffer) => {
      const str = chunk.toString();
      if (str.includes('\r') || str.includes('\n')) {
        manualEnter = true;
        done = true;
        logInfo(options, 'User signaled login completion via terminal Enter key.');
      }
    };
    try {
      stdin.on('data', onData);
      stdin.resume?.();
    } catch {
      // stdin might not be resumable in some non-interactive environments
    }
  }

  try {
    while (!done && Date.now() - startTime < timeoutMs) {
      options.signal?.throwIfAborted();
      await sleep(1_000, options.signal);
      if (done || manualEnter) break;
      options.signal?.throwIfAborted();

      const currentUrlRaw = await evaluate(cdp, 'location.href', options).catch(() => null);
      if (!currentUrlRaw) continue;
      const currentUrl = String(currentUrlRaw);
      let currentParsed: URL;
      try {
        currentParsed = new URL(currentUrl);
      } catch {
        continue;
      }
      if (currentParsed.origin !== targetUrl.origin) {
        continue;
      }

      let autoReason: string | null = null;

      // 1. New or modified target-origin auth cookie (full URL preserves subpath cookies)
      const currentCookies = await readTargetCookies([currentUrl, targetUrl.toString()]);
      for (const [key, { name, value }] of currentCookies) {
        if (
          /session|auth|token|jwt|sid|user|logged/i.test(name) &&
          !/csrf|xsrf|state|nonce|captcha/i.test(name) &&
          (!baselineCookies.has(key) || baselineCookies.get(key)?.value !== value)
        ) {
          autoReason = 'Detected authenticated session cookies.';
          break;
        }
      }

      // 2. New or updated auth key in localStorage / sessionStorage
      if (!autoReason) {
        const currentStorage = await readTargetStorage();
        for (const [prefixedKey, value] of currentStorage) {
          const rawKey = prefixedKey.slice(prefixedKey.indexOf(':') + 1);
          if (
            /token|auth|jwt|session|user|id_token|access_token/i.test(rawKey) &&
            !/csrf|xsrf|state|nonce|captcha/i.test(rawKey) &&
            (!baselineStorage.has(prefixedKey) || baselineStorage.get(prefixedKey) !== value)
          ) {
            autoReason = 'Detected authentication tokens in web storage.';
            break;
          }
        }
      }

      // 3. URL transition away from loginPageUrl to a non-auth/non-2FA path
      if (!autoReason) {
        const pathAndQuery = currentParsed.pathname + currentParsed.search + currentParsed.hash;
        if (
          currentUrl !== loginPageUrl &&
          !/(?:login|signin|sign-in|auth|oauth|sso|2fa|mfa|otp|verify|challenge|step-)/i.test(
            pathAndQuery,
          )
        ) {
          autoReason = `Detected navigation to post-login URL: ${redactUrl(currentUrl)}`;
        }
      }

      if (manualEnter) break;
      if (autoReason) {
        if (await hasActivePasswordInput()) {
          continue;
        }
        logInfo(options, autoReason);
        done = true;
        break;
      }
    }
  } finally {
    if (onData && stdin) {
      try {
        stdin.off('data', onData);
        stdin.pause?.();
      } catch {}
    }
  }

  if (!done) {
    warnings.push(`Interactive login timed out after ${timeoutMs}ms; proceeding with inspection.`);
  } else {
    state.network.entries.length = 0;
    state.network.requests.clear();
    state.network.activeRequests.clear();
    state.network.dropped = 0;
    state.network.truncated = false;
    state.network.bodyFetchCount = 0;
    state.network.pendingBodies.clear();
    state.inflight = 0;
    state.lastNetworkActivity = Date.now();
    state.console.entries.length = 0;
    state.console.counts = {};
    state.console.truncated = false;
    state.errors.uncaught.length = 0;
    state.errors.logErrors.length = 0;
    state.dialogs.length = 0;
    state.mainDocumentResponse = null;
    state.loadFired = false;

    const cdpOptions = { timeoutMs: options.timeoutMs, signal: options.signal };
    const afterUrl = await evaluate(cdp, 'location.href', options).catch(() => null);
    if (String(afterUrl || '') === targetUrl.toString()) {
      await cdp.send('Page.reload', {}, cdpOptions);
    } else {
      const nav = await cdp.send('Page.navigate', { url: targetUrl.toString() }, cdpOptions);
      if (nav?.frameId) state.mainFrameId = nav.frameId;
    }
    await waitForLoad(state, options, warnings).catch(() => {});
    await waitForNetworkIdle(state, options).catch(() => {});
  }
}

const PROTECTED_ROUTE_SEGMENT_RE =
  /(?:^|\/)(?:dashboard|admin|account|settings|profile|app|portal|billing|offers|orders|console|workspace)(?:\/|$)/i;

function normalizePathForDivergence(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

export function computeNavigationDivergence(requestedUrl: URL, finalUrl: URL): boolean {
  if (requestedUrl.origin !== finalUrl.origin) return true;
  return (
    normalizePathForDivergence(requestedUrl.pathname) !==
    normalizePathForDivergence(finalUrl.pathname)
  );
}

export function detectAuthStatus({
  targetUrl,
  finalUrl,
  httpStatus,
  networkEntries,
  probe,
  cookies,
}: {
  targetUrl: URL;
  finalUrl: string;
  httpStatus: number | null;
  networkEntries: any[];
  probe: any;
  cookies: any;
}): { status: 'authenticated' | 'unauthenticated' | 'unknown'; reason?: string } {
  let parsedFinal: URL | null = null;
  try {
    parsedFinal = new URL(finalUrl);
  } catch {}

  const targetPath = targetUrl.pathname;
  const targetHost = targetUrl.hostname;
  const finalPath = parsedFinal?.pathname ?? '';
  const finalHost = parsedFinal?.hostname ?? '';
  const isTargetLogin = /(?:login|signin|sign-in|auth|authenticate|sso|oauth|accounts)/i.test(
    targetPath,
  );

  // 1. Network Status Codes
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: 'unauthenticated',
      reason: httpStatus === 401 ? 'HTTP 401 Unauthorized' : 'HTTP 403 Forbidden',
    };
  }
  const docEntries = (networkEntries ?? []).filter(
    (e: any) => e.resourceType === 'Document' || e.initiatorType === 'navigation',
  );
  const latestDoc = docEntries.length ? docEntries[docEntries.length - 1] : null;
  if (latestDoc && (latestDoc.status === 401 || latestDoc.status === 403)) {
    return {
      status: 'unauthenticated',
      reason: latestDoc.status === 401 ? 'HTTP 401 Unauthorized' : 'HTTP 403 Forbidden',
    };
  }

  const hasSameOriginApiAuthFailure = (networkEntries ?? []).some((e: any) => {
    if (e?.resourceType !== 'Fetch' && e?.resourceType !== 'XHR') return false;
    if (e.status !== 401 && e.status !== 403) return false;
    try {
      return new URL(e.url).origin === targetUrl.origin;
    } catch {
      return false;
    }
  });
  if (!isTargetLogin && hasSameOriginApiAuthFailure) {
    return {
      status: 'unauthenticated',
      reason: 'Same-origin API request returned HTTP 401/403',
    };
  }

  // 2. Behavioral Redirect Heuristics
  const isFinalLogin =
    /(?:^|\/)(login|signin|sign-in|auth|authenticate|sso|oauth|accounts)(?:\/|$|\.|\?)/i.test(
      finalPath,
    );
  const isThirdPartyAuthHost =
    /(?:accounts\.google\.com|login\.microsoftonline\.com|auth0\.com|okta\.com|clerk\.)/i.test(
      finalHost,
    );

  const hasRedirected = finalPath !== targetPath || finalHost !== targetHost;
  if (
    !isTargetLogin &&
    hasRedirected &&
    (isFinalLogin || (isThirdPartyAuthHost && finalHost !== targetHost))
  ) {
    return {
      status: 'unauthenticated',
      reason: `Redirected to authentication page: ${redactUrl(finalUrl)}`,
    };
  }

  // 3. DOM / Form Heuristics (Password / Sign-in form detection on non-login targets)
  const forms = probe?.forms?.items ?? [];
  const isRawPasswordControl = (ctrl: any) =>
    Boolean(
      ctrl &&
      ctrl.rendered !== false &&
      (ctrl.type === 'password' || /password/i.test(ctrl.name ?? '')),
    );
  const isNewPasswordControl = (ctrl: any) =>
    Boolean(ctrl && /\bnew-password\b/i.test(String(ctrl.autocomplete ?? '')));
  const isSignInPasswordControl = (ctrl: any) =>
    isRawPasswordControl(ctrl) && !isNewPasswordControl(ctrl);

  const formControls: any[] = [];
  for (const f of forms) {
    if (!f) continue;
    if (Array.isArray(f.inputs)) {
      formControls.push(...f.inputs);
    } else {
      formControls.push(f);
    }
  }
  const rawFormPasswords = formControls.filter(isRawPasswordControl);
  const hasSignInFormPassword = rawFormPasswords.some((ctrl) => !isNewPasswordControl(ctrl));
  const allFormPasswordsAreNew =
    rawFormPasswords.length > 0 && rawFormPasswords.every(isNewPasswordControl);

  const interactiveItems = probe?.interactive?.items ?? [];
  const interactiveHasPassword =
    !allFormPasswordsAreNew && interactiveItems.some(isSignInPasswordControl);

  const landmarkCount = (entry: any): number =>
    typeof entry?.count === 'number'
      ? entry.count
      : Array.isArray(entry?.items)
        ? entry.items.length
        : 0;
  const mainCount = landmarkCount(probe?.landmarks?.main);
  const navCount =
    landmarkCount(probe?.landmarks?.navigation) + landmarkCount(probe?.landmarks?.nav);
  const asideCount =
    landmarkCount(probe?.landmarks?.complementary) + landmarkCount(probe?.landmarks?.aside);
  const totalInteractiveCount =
    typeof probe?.interactive?.count === 'number'
      ? probe.interactive.count
      : interactiveItems.length;
  const nonPasswordInteractiveCount = interactiveItems.filter(
    (ctrl: any) => !isRawPasswordControl(ctrl),
  ).length;
  const didNotRedirect = parsedFinal !== null && parsedFinal.pathname === targetUrl.pathname;
  const hasRichAppShell =
    didNotRedirect &&
    mainCount > 0 &&
    (navCount > 0 || asideCount > 0) &&
    (totalInteractiveCount >= 5 || nonPasswordInteractiveCount >= 4);

  if (!isTargetLogin && !hasRichAppShell && (hasSignInFormPassword || interactiveHasPassword)) {
    return {
      status: 'unauthenticated',
      reason: 'Unauthenticated sign-in form with password input detected',
    };
  }

  // 4. Token & Storage Inspection
  const AUTH_EXCLUDED_KEY_RE =
    /(?:anon|anonymous|guest|visitor|csrf|xsrf|nonce|captcha|pkce|code[_-]?verifier|centralauthanon|mwuser-sessionid|analytics|telemetry|consent|theme|device[_-]?id|client[_-]?id|session[_-]?start|session[_-]?count|session[_-]?depth|_ga_session|hjsession|intercom[_-]?session|amplitude[_-]?session|(?:cart|device|push|fcm|recaptcha|turnstile|captcha|preview)[_-]?token|(?:^|[_.:-])(?:state|lang|pref|public)(?:$|[_.:-]))/i;
  const AUTH_EXPLICIT_KEY_RE =
    /^(?:__(?:secure|host)-)?(?:(?:_?[a-z0-9][a-z0-9_.:@-]{0,100}[_.:-])?(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|session[_-]?id|session|token|sid|jwt|bearer|phpsessid|jsessionid|connect\.sid|logged[_-]?in)(?:\.\d+)?|firebase:authUser:[^:\s]+(?::[^:\s]+)?)$/i;
  const STORAGE_FALSY_VALUES = new Set([
    'false',
    '0',
    'null',
    'undefined',
    'guest',
    'anon',
    '{}',
    '[]',
  ]);
  const COOKIE_FALSY_VALUES = new Set(['false', '0', 'null', 'deleted', 'guest', 'anon']);

  const isAuthKeyName = (rawName: unknown): boolean => {
    const name = String(rawName ?? '').trim();
    if (!name || AUTH_EXCLUDED_KEY_RE.test(name)) return false;
    return AUTH_EXPLICIT_KEY_RE.test(name);
  };

  const hasNonTrivialStorageValue = (entry: any): boolean => {
    if (!entry || typeof entry !== 'object') return false;
    const rawLength =
      typeof entry.length === 'number' ? entry.length : String(entry.value ?? '').length;
    if (rawLength < 8) return false;
    if (typeof entry.value === 'string' && entry.value !== '[REDACTED]') {
      const normalized = entry.value.trim().toLowerCase();
      if (!normalized || STORAGE_FALSY_VALUES.has(normalized)) return false;
    }
    return true;
  };

  const hasNonTrivialCookieValue = (c: any): boolean => {
    if (!c || typeof c !== 'object') return false;
    if (typeof c.value === 'string' && c.value !== '[REDACTED]') {
      const trimmed = c.value.trim();
      if (trimmed.length < 4) return false;
      if (COOKIE_FALSY_VALUES.has(trimmed.toLowerCase())) return false;
      return true;
    }
    if (typeof c.size === 'number') {
      return c.size - String(c.name ?? '').length >= 6;
    }
    return true;
  };

  const localEntries = Array.isArray(probe?.storage?.localStorage?.entries)
    ? probe.storage.localStorage.entries
    : [];
  const sessionEntries = Array.isArray(probe?.storage?.sessionStorage?.entries)
    ? probe.storage.sessionStorage.entries
    : [];
  const allStorageEntries = [...localEntries, ...sessionEntries];
  const hasAuthToken = allStorageEntries.some(
    (entry: any) => isAuthKeyName(entry?.key) && hasNonTrivialStorageValue(entry),
  );
  const cookieList = cookies?.entries ?? cookies?.items ?? [];
  const hasAuthCookie = cookieList.some(
    (c: any) => isAuthKeyName(c?.name) && hasNonTrivialCookieValue(c),
  );
  const redirectedProtectedToRoot =
    targetUrl.pathname !== '/' && parsedFinal !== null && parsedFinal.pathname === '/';

  if (
    !redirectedProtectedToRoot &&
    !hasSameOriginApiAuthFailure &&
    (hasAuthToken || hasAuthCookie)
  ) {
    return { status: 'authenticated' };
  }

  if (
    !isTargetLogin &&
    redirectedProtectedToRoot &&
    !hasAuthToken &&
    !hasAuthCookie &&
    PROTECTED_ROUTE_SEGMENT_RE.test(targetPath)
  ) {
    return {
      status: 'unauthenticated',
      reason: `Client-side redirect from protected path (${targetPath}) to root without active auth session`,
    };
  }

  return { status: 'unknown' };
}

function mapCookieMetadata(cookie: any) {
  return {
    name: String(cookie?.name ?? ''),
    domain: String(cookie?.domain ?? ''),
    path: String(cookie?.path ?? '/'),
    expires:
      typeof cookie?.expires === 'number' && cookie.expires > 0
        ? new Date(cookie.expires * 1000).toISOString()
        : typeof cookie?.expires === 'string'
          ? cookie.expires
          : null,
    session: Boolean(cookie?.session),
    httpOnly: Boolean(cookie?.httpOnly),
    secure: Boolean(cookie?.secure),
    sameSite: cookie?.sameSite ?? null,
  };
}

function cookieMatchesTargetUrl(cookie: any, targetUrl: URL): boolean {
  const rawDomain = String(cookie?.domain ?? '')
    .trim()
    .toLowerCase();
  const reqHost = targetUrl.hostname.toLowerCase();
  if (!rawDomain) return false;
  if (rawDomain.startsWith('.')) {
    const bare = rawDomain.slice(1);
    if (!bare) return false;
    if (reqHost !== bare && !reqHost.endsWith(`.${bare}`)) return false;
  } else if (reqHost !== rawDomain) {
    return false;
  }
  const cookiePath = String(cookie?.path || '/');
  const reqPath = targetUrl.pathname || '/';
  const pathMatch =
    reqPath === cookiePath ||
    (cookiePath.endsWith('/')
      ? reqPath.startsWith(cookiePath)
      : reqPath.startsWith(`${cookiePath}/`));
  if (!pathMatch) return false;
  if (cookie?.secure && targetUrl.protocol !== 'https:') return false;
  return true;
}

export interface StorageStateData {
  cookies: Array<Record<string, any>>;
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
    sessionStorage: Array<{ name: string; value: string }>;
  }>;
}

export function parseStorageStatePayload(raw: unknown): StorageStateData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageError(
      '--storage-state JSON must be an object with optional cookies and origins arrays',
    );
  }
  const obj = raw as Record<string, unknown>;
  if (obj.cookies !== undefined && !Array.isArray(obj.cookies)) {
    throw new UsageError('--storage-state "cookies" must be an array');
  }
  if (obj.origins !== undefined && !Array.isArray(obj.origins)) {
    throw new UsageError('--storage-state "origins" must be an array');
  }
  const cookies: Array<Record<string, any>> = [];
  for (const item of (obj.cookies as unknown[]) ?? []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new UsageError('--storage-state cookie entry must be an object');
    }
    const c = item as Record<string, unknown>;
    if (typeof c.name !== 'string' || !c.name || /[\r\n\0]/.test(c.name)) {
      throw new UsageError('--storage-state cookie entry requires a valid string name');
    }
    if (typeof c.value !== 'string' || /[\r\n\0]/.test(c.value)) {
      throw new UsageError('--storage-state cookie value must be a valid string');
    }
    cookies.push({ ...c });
  }
  const origins: StorageStateData['origins'] = [];
  const parsePairs = (list: unknown, label: string): Array<{ name: string; value: string }> => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      throw new UsageError(`--storage-state "${label}" must be an array`);
    }
    return list.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new UsageError(`--storage-state ${label} entry must be an object`);
      }
      const pair = entry as Record<string, unknown>;
      if (typeof pair.name !== 'string' || !pair.name || /[\r\n\0]/.test(pair.name)) {
        throw new UsageError(`--storage-state ${label} entry requires a valid string name`);
      }
      if (pair.value !== undefined && typeof pair.value !== 'string') {
        throw new UsageError(`--storage-state ${label} entry value must be a string`);
      }
      return { name: pair.name, value: String(pair.value ?? '') };
    });
  };
  for (const item of (obj.origins as unknown[]) ?? []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new UsageError('--storage-state origin entry must be an object');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.origin !== 'string' || !entry.origin.trim()) {
      throw new UsageError('--storage-state origin entry requires an origin string');
    }
    origins.push({
      origin: entry.origin,
      localStorage: parsePairs(entry.localStorage, 'localStorage'),
      sessionStorage: parsePairs(entry.sessionStorage, 'sessionStorage'),
    });
  }
  return { cookies, origins };
}

async function seedOriginStorage(
  cdp: CdpClient,
  targetUrl: URL,
  options: any,
  warnings: string[],
  cdpOptions: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | null> {
  let stateData: StorageStateData | null = null;
  if (options.storageStateData) {
    stateData = parseStorageStatePayload(options.storageStateData);
  } else if (options.storageState && typeof options.storageState === 'object') {
    stateData = parseStorageStatePayload(options.storageState);
  }

  const localEntries: Array<[string, string]> = [];
  const sessionEntries: Array<[string, string]> = [];

  if (stateData) {
    const matchingCookies: Array<Record<string, any>> = [];
    let skippedCookies = 0;
    for (const rawCookie of stateData.cookies) {
      let domain = typeof rawCookie.domain === 'string' ? rawCookie.domain : '';
      let cookiePath = typeof rawCookie.path === 'string' && rawCookie.path ? rawCookie.path : '/';
      if (!domain && typeof rawCookie.url === 'string') {
        try {
          const parsedCookieUrl = new URL(rawCookie.url);
          domain = parsedCookieUrl.hostname;
          if (!rawCookie.path) cookiePath = parsedCookieUrl.pathname || '/';
        } catch {}
      }
      const candidate = { ...rawCookie, domain, path: cookiePath };
      if (!cookieMatchesTargetUrl(candidate, targetUrl)) {
        skippedCookies += 1;
        continue;
      }
      const cdpCookie: Record<string, any> = {
        name: rawCookie.name,
        value: rawCookie.value,
        domain,
        path: cookiePath,
        secure: Boolean(rawCookie.secure),
        httpOnly: Boolean(rawCookie.httpOnly),
      };
      if (['Strict', 'Lax', 'None'].includes(String(rawCookie.sameSite))) {
        cdpCookie.sameSite = rawCookie.sameSite;
      }
      if (
        typeof rawCookie.expires === 'number' &&
        Number.isFinite(rawCookie.expires) &&
        rawCookie.expires > 0
      ) {
        cdpCookie.expires = rawCookie.expires;
      }
      matchingCookies.push(cdpCookie);
    }
    if (skippedCookies > 0) {
      warnings.push(
        `Skipped ${skippedCookies} cookie(s) from --storage-state outside target origin.`,
      );
    }
    if (matchingCookies.length > 0) {
      await cdp.send('Network.setCookies', { cookies: matchingCookies }, cdpOptions);
    }

    let skippedOrigins = 0;
    for (const entry of stateData.origins) {
      let parsedOrigin: URL | null = null;
      try {
        parsedOrigin = new URL(entry.origin);
      } catch {}
      if (!parsedOrigin || parsedOrigin.origin !== targetUrl.origin) {
        skippedOrigins += 1;
        continue;
      }
      for (const item of entry.localStorage) {
        localEntries.push([item.name, item.value]);
      }
      for (const item of entry.sessionStorage) {
        sessionEntries.push([item.name, item.value]);
      }
    }
    if (skippedOrigins > 0) {
      warnings.push(
        `Skipped ${skippedOrigins} origin storage block(s) from --storage-state outside target origin.`,
      );
    }
  }

  if (Array.isArray(options.localStorage)) {
    for (const entry of options.localStorage) {
      if (entry && typeof entry.key === 'string' && entry.key) {
        localEntries.push([entry.key, String(entry.value ?? '')]);
      }
    }
  }

  if (localEntries.length === 0 && sessionEntries.length === 0) {
    return null;
  }

  const seedScript = `(() => {
    try {
      if (location.origin !== ${JSON.stringify(targetUrl.origin)}) return;
      const localItems = ${JSON.stringify(localEntries)};
      const sessionItems = ${JSON.stringify(sessionEntries)};
      for (const [k, v] of localItems) {
        try { localStorage.setItem(k, v); } catch {}
      }
      for (const [k, v] of sessionItems) {
        try { sessionStorage.setItem(k, v); } catch {}
      }
    } catch {}
  })()`;
  const res = await cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: seedScript },
    cdpOptions,
  );
  return res?.identifier ?? null;
}

async function buildSessionDiagnostics(
  cdp: CdpClient,
  parsedFinalUrl: URL,
  cookies: any,
  browserInfo: any,
  options: any,
): Promise<any> {
  const isPrivate = browserInfo?.browserMode === 'private' || Boolean(options.private);
  let metadataEntries: any[] = [];

  if (!cookies?.error && Array.isArray(cookies?.entries)) {
    metadataEntries = cookies.entries.map(mapCookieMetadata);
  } else {
    try {
      const netRes = await cdp.send(
        'Network.getCookies',
        { urls: [parsedFinalUrl.toString()] },
        { timeoutMs: options?.timeoutMs, signal: options?.signal },
      );
      if (Array.isArray(netRes?.cookies)) {
        metadataEntries = netRes.cookies.slice(0, DEFAULTS.maxStorage).map(mapCookieMetadata);
      } else {
        throw new Error('Network.getCookies returned non-array');
      }
    } catch {
      try {
        const storageRes = await cdp.send(
          'Storage.getCookies',
          browserInfo?.browserContextId ? { browserContextId: browserInfo.browserContextId } : {},
          { timeoutMs: options?.timeoutMs, signal: options?.signal },
        );
        const allCookies = Array.isArray(storageRes?.cookies) ? storageRes.cookies : [];
        metadataEntries = allCookies
          .filter((c: any) => cookieMatchesTargetUrl(c, parsedFinalUrl))
          .slice(0, DEFAULTS.maxStorage)
          .map(mapCookieMetadata);
      } catch {
        metadataEntries = [];
      }
    }
  }

  const profileDirectory = isPrivate ? null : (browserInfo?.profileDirectory ?? null);
  const browserMode = browserInfo?.browserMode ?? null;
  const reused = Boolean(browserInfo?.reused);
  const cookieStoreOnDisk = Boolean(
    !isPrivate &&
    browserMode === 'managed' &&
    profileDirectory &&
    (fs.existsSync(path.join(profileDirectory, 'Default', 'Network', 'Cookies')) ||
      fs.existsSync(path.join(profileDirectory, 'Default', 'Cookies'))),
  );

  let persistence: { status: string; cookieStoreOnDisk: boolean; note: string };
  if (isPrivate) {
    persistence = {
      status: 'ephemeral',
      cookieStoreOnDisk: false,
      note: 'Private/incognito profile is ephemeral and not persisted to disk.',
    };
  } else if (browserMode === 'isolated-cdp') {
    persistence = {
      status: 'external-cdp',
      cookieStoreOnDisk: false,
      note: 'External --cdp browser manages an isolated incognito context.',
    };
  } else if (browserMode === 'personal') {
    persistence = {
      status: 'personal-browser-managed',
      cookieStoreOnDisk: false,
      note: 'Personal browser owns its profile persistence; disk flush depends on that browser.',
    };
  } else if (reused || Boolean(options.explicitHeaded || (options.headed && !options.login))) {
    persistence = {
      status: 'unconfirmed-while-running',
      cookieStoreOnDisk,
      note: 'Managed browser remains running; disk cookie persistence is not confirmed until clean browser shutdown.',
    };
  } else {
    persistence = {
      status: 'pending-clean-shutdown',
      cookieStoreOnDisk,
      note: 'Cookies are held in active Chromium memory until clean Browser.close at exit; abrupt termination before exit may prevent disk flush.',
    };
  }

  return {
    profileId: browserInfo?.profileId ?? null,
    profileDirectory,
    browserMode,
    lifecycle: reused ? 'reused' : 'launched',
    devToolsEndpointPresent: Boolean(browserInfo?.devToolsEndpointPresent),
    lockState: browserInfo?.lockState ?? 'none',
    persistence,
    targetOrigin: parsedFinalUrl.origin,
    cookies: {
      count: metadataEntries.length,
      entries: metadataEntries,
    },
  };
}

export async function inspectPage(cdp: CdpClient, options: any, browserInfo?: any): Promise<any> {
  const warnings: string[] = [];
  const startedAt = Date.now();
  const state = attachCaptureHandlers(cdp, options);

  let disposeGuard: (() => Promise<void>) | null = null;
  let perfScriptId: string | null = null;
  let storageSeedScriptId: string | null = null;
  try {
    options.signal?.throwIfAborted();
    const isShared = Boolean(
      options.sharedProfile ||
      options.browserMode === 'personal' ||
      options.browserMode === 'managed' ||
      browserInfo?.sharedProfile ||
      browserInfo?.browserMode === 'personal' ||
      browserInfo?.browserMode === 'managed',
    );
    const emulationState = { timezoneApplied: false, localeApplied: false };
    disposeGuard = await preparePage(
      cdp,
      { ...options, sharedProfile: isShared },
      warnings,
      emulationState,
    );
    const cdpOptions = { timeoutMs: options.timeoutMs, signal: options.signal };
    perfScriptId = await installPerformanceObservers(cdp, warnings, cdpOptions);
    const initialFrame = await cdp.send('Page.getFrameTree', {}, cdpOptions);
    state.mainFrameId = initialFrame.frameTree?.frame?.id ?? null;
    const targetUrl = await validateResolvedTargetUrl(options.url, cdpOptions);
    storageSeedScriptId = await seedOriginStorage(cdp, targetUrl, options, warnings, cdpOptions);
    logInfo(options, `Navigating to ${redactUrl(targetUrl.toString())}`);
    if (options.login) {
      await cdp.send('Page.bringToFront', {}, cdpOptions).catch(() => {});
    }
    const navigation = await cdp.send('Page.navigate', { url: targetUrl.toString() }, cdpOptions);
    if (navigation.errorText) {
      if (navigation.errorText.includes('ERR_HTTP_RESPONSE_CODE_FAILURE')) {
        warnings.push(`Navigation reported HTTP error response code: ${navigation.errorText}`);
      } else {
        throw new InspectorError(`Navigation failed: ${navigation.errorText}`, 'NAVIGATION_FAILED');
      }
    }
    state.mainFrameId = navigation.frameId || state.mainFrameId;
    await waitForLoad(state, options, warnings);

    if (options.login) {
      await waitForInteractiveLogin(cdp, targetUrl, state, options, warnings);
    }

    if (options.waitFor) {
      const found = await waitForSelector(cdp, options.waitFor, options);
      if (!found) {
        warnings.push(
          options.waitVisible
            ? `Selector did not become visible before timeout: ${options.waitFor}`
            : `Selector did not appear before timeout: ${options.waitFor}`,
        );
      }
    }
    if (!(await waitForNetworkIdle(state, options))) {
      warnings.push('Network-idle deadline reached; pending requests remain in the report');
    }
    if (options.waitMs > 0) await sleep(options.waitMs, options.signal);
    options.signal?.throwIfAborted();

    const finalUrlRaw = await evaluate(cdp, 'location.href', options).catch(() =>
      targetUrl.toString(),
    );
    let parsedFinalUrl: URL;
    try {
      if (finalUrlRaw && !String(finalUrlRaw).startsWith('chrome-error:')) {
        parsedFinalUrl = validateTargetUrl(String(finalUrlRaw));
      } else {
        parsedFinalUrl = targetUrl;
      }
    } catch {
      parsedFinalUrl = targetUrl;
    }
    const finalUrl = parsedFinalUrl.toString();
    const navigationDiverged = computeNavigationDivergence(targetUrl, parsedFinalUrl);
    if (navigationDiverged) {
      warnings.push(
        `Navigation diverged from requested URL: ${redactUrl(targetUrl.toString())} -> ${redactUrl(finalUrl)}`,
      );
    }
    if (isPrivateHost(parsedFinalUrl.hostname)) {
      warnings.push('Target is a private/loopback host; only inspect trusted applications.');
    }

    const hasExplicitScroll =
      Array.isArray(options.actions) && options.actions.some((a: any) => a?.type === 'scroll');
    if (options.matrix && !hasExplicitScroll) {
      await evaluate(
        cdp,
        `(() => {
          try {
            window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
            if (document.documentElement) {
              document.documentElement.scrollTop = 0;
              document.documentElement.scrollLeft = 0;
            }
            if (document.body) {
              document.body.scrollTop = 0;
              document.body.scrollLeft = 0;
            }
          } catch {}
        })()`,
        options,
      ).catch(() => {});
    }

    // Probe with one retry if the execution context was replaced by a late SPA navigation.
    const probeConfig = makeProbeConfig(options);
    const probeExpression = `(${inPageProbe.toString()})(${JSON.stringify(probeConfig)})`;
    let probe: any = null;
    let lastProbeError: any = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        probe = await evaluate(cdp, probeExpression, options, {
          timeoutMs: Math.max(options.timeoutMs, 45_000),
        });
        break;
      } catch (error: any) {
        lastProbeError = error;
        if (!/context|destroyed|navigat/i.test(error.message)) break;
        await sleep(500, options.signal);
      }
    }
    if (!probe) {
      throw new InspectorError(
        `DOM probe failed: ${lastProbeError?.message ?? 'unknown error'}`,
        'PROBE_FAILED',
      );
    }
    if (probe.error) {
      throw new InspectorError(`DOM probe returned an error: ${probe.error}`, 'PROBE_FAILED');
    }

    const interactions = await performInteractions(cdp, options, probe, state);
    if (interactions.finalProbe) {
      probe = interactions.finalProbe;
      delete interactions.finalProbe;
    }
    warnings.push(...interactions.warnings);
    warnings.push(...(probe.warnings || []));
    const performanceInfo = await collectPerformance(cdp, probe.page, warnings, options);
    const cookies = options.showCookies
      ? await collectCookies(cdp, finalUrl, options)
      : await collectCookies(cdp, finalUrl, { ...options, showCookies: false });
    const session = await buildSessionDiagnostics(
      cdp,
      parsedFinalUrl,
      cookies,
      browserInfo,
      options,
    );
    const a11y = await collectA11y(cdp, options, warnings);
    const frames = await collectFrameTree(cdp, warnings, options);
    options.signal?.throwIfAborted();
    const screenshots = await takeScreenshot(cdp, options, warnings);
    options.signal?.throwIfAborted();

    if (state.network.pendingBodies.size > 0) {
      await Promise.race([
        Promise.allSettled([...state.network.pendingBodies]),
        sleep(2_000, options.signal).catch(() => {}),
      ]);
    }

    const networkEntries = state.network.entries.map((entry: any) => ({
      requestId: entry.requestId,
      url: entry.url,
      method: entry.method,
      resourceType: entry.resourceType,
      initiatorType: entry.initiatorType,
      status: entry.status,
      statusText: entry.statusText,
      mimeType: entry.mimeType,
      fromDiskCache: entry.fromDiskCache ?? false,
      fromServiceWorker: entry.fromServiceWorker ?? false,
      state: entry.state === 'sent' ? 'pending' : entry.state,
      sent: true,
      streaming: Boolean(entry.streaming),
      redirected: Boolean(entry.redirected),
      failed: Boolean(entry.failed || (entry.status != null && entry.status >= 400)),
      aborted: Boolean(entry.aborted),
      errorText: entry.errorText,
      canceled: entry.canceled,
      blockedReason: entry.blockedReason,
      durationMs: entry.durationMs ?? null,
      encodedDataLength: entry.encodedDataLength ?? null,
      ...(entry.responseBody !== undefined ? { responseBody: entry.responseBody } : {}),
      ...(entry.responseBodyTruncated ? { responseBodyTruncated: true } : {}),
    }));
    const statusClasses: Record<string, number> = {
      sent: networkEntries.length,
      completed: 0,
      failed: 0,
      aborted: 0,
      canceled: 0,
      pending: 0,
    };
    let failedCount = 0;
    for (const entry of networkEntries) {
      statusClasses[entry.state] = (statusClasses[entry.state] || 0) + 1;
      if (entry.state === 'failed' || (entry.status != null && entry.status >= 400))
        failedCount += 1;
      if (entry.status != null) {
        const cls = `${Math.floor(entry.status / 100)}xx`;
        statusClasses[cls] = (statusClasses[cls] || 0) + 1;
      }
    }
    const byType: Record<string, number> = {};
    for (const entry of networkEntries) {
      const type = entry.resourceType || 'Other';
      byType[type] = (byType[type] || 0) + 1;
    }
    const failures = networkEntries
      .filter((entry: any) => entry.failed || (entry.status != null && entry.status >= 400))
      .slice(0, 50);
    const slowest = [...networkEntries]
      .filter((entry: any) => typeof entry.durationMs === 'number')
      .sort((a: any, b: any) => b.durationMs - a.durationMs)
      .slice(0, 10);

    const mainDocument = state.mainDocumentResponse;
    const httpStatus = mainDocument?.status ?? null;

    const auth = detectAuthStatus({
      targetUrl,
      finalUrl,
      httpStatus,
      networkEntries,
      probe,
      cookies,
    });

    if (auth.status === 'unauthenticated') {
      const issueMessage = `Authentication required: ${auth.reason || 'Page requires active user session'}`;
      probe.issues = probe.issues || [];
      probe.issues.unshift({
        code: 'AUTH_REQUIRED',
        severity: 'warn',
        message: issueMessage,
      });
      warnings.push(`${issueMessage}. Run with --login to authenticate interactively.`);
    }

    const report: any = {
      ok: true,
      schemaVersion: SCHEMA_VERSION,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      generatedAt: new Date().toISOString(),
      durationMs: null,
      navigationDiverged,
      auth,
      session,
      target: {
        requestedUrl: targetUrl.toString(),
        finalUrl,
        navigationDiverged,
        title: probe.page?.title ?? null,
        httpStatus,
        mimeType: mainDocument?.mimeType ?? null,
      },
      environment: {
        browser: browserInfo?.version?.Browser ?? null,
        protocolVersion: browserInfo?.version?.['Protocol-Version'] ?? null,
        executable: browserInfo?.executable ?? null,
        browserMode: browserInfo?.browserMode ?? null,
        profileId: browserInfo?.profileId ?? null,
        profileDirectory: browserInfo?.profileDirectory ?? browserInfo?.tempDir ?? null,
        viewport: { ...options.viewport },
        touch: options.touch || Boolean(options.viewport.mobile),
        userAgent: probe.page?.navigator?.userAgent ?? null,
        colorScheme: options.colorScheme,
        reducedMotion: options.reducedMotion,
        timezone: emulationState.timezoneApplied ? options.timezone : null,
        locale: emulationState.localeApplied ? options.locale : null,
        headers: options.headers.map((header: any) => header.name),
      },
      page: probe.page,
      dom: probe.dom,
      landmarks: probe.landmarks,
      headings: probe.headings,
      headingsOutline:
        probe.headings?.items?.map((h: any) => `h${h.level}: ${h.text || '(empty)'}`) ?? [],
      forms: probe.forms,
      interactive: probe.interactive,
      interactiveTreeText: probe.interactive?.items
        ? formatInteractiveTreeText(probe.interactive.items)
        : '',
      images: probe.images,
      duplicateIds: probe.duplicateIds,
      frames,
      network: options.network
        ? {
            total: networkEntries.length,
            failed: failedCount,
            statusClasses,
            requests: networkEntries,
            summary: {
              total: networkEntries.length,
              failed: failedCount,
              statusClasses,
              byType,
              truncated: state.network.truncated,
              dropped: state.network.dropped,
            },
            failures,
            slowest,
          }
        : null,
      console: options.console
        ? {
            entries: state.console.entries,
            errors: state.console.entries.filter((entry: any) =>
              ['error', 'assert'].includes(entry.type),
            ),
            counts: state.console.counts,
            truncated: state.console.truncated,
          }
        : null,
      errors: state.errors,
      dialogs: state.dialogs,
      a11y,
      performance: performanceInfo,
      storage: probe.storage,
      cookies,
      cssVars: probe.cssVars,
      screenshots,
      issues: probe.issues,
      interactions: interactions.enabled ? interactions : null,
      warnings: Array.from(new Set(warnings)),
      meta: {
        options: sanitizeOptionsForReport(options, finalUrl),
        limits: {
          maxNodes: options.maxNodes,
          maxDepth: options.maxDepth,
          textLimit: options.textLimit,
          attributeLimit: options.attributeLimit,
          maxNetwork: options.maxNetwork,
          maxConsole: options.maxConsole,
          maxA11y: options.maxA11y,
          maxStorage: DEFAULTS.maxStorage,
          maxCssVars: DEFAULTS.maxCssVars,
        },
        truncation: {
          dom: Boolean(probe.dom?.truncated || probe.dom?.stats?.truncated),
          nodesDropped: probe.dom?.stats?.droppedNodes ?? 0,
          interactive: Boolean(probe.interactive?.truncated),
          images: Boolean(probe.images?.truncated),
          network: Boolean(state.network.truncated),
          networkDropped: state.network.dropped,
          console: Boolean(state.console.truncated),
          a11y: Boolean(a11y?.truncated),
          storage: Boolean(
            probe.storage?.localStorage?.truncated || probe.storage?.sessionStorage?.truncated,
          ),
          cssVars: Boolean(probe.cssVars?.truncated),
          screenshots: Boolean(
            (options.screenshot && screenshots.length === 0) ||
            warnings.some((warning) => warning.startsWith('Full-page screenshot clipped')),
          ),
        },
        crossOriginIframes: probe.dom?.stats?.crossOriginIframes ?? 0,
        ...(probe.devOverlayDetected ? { devOverlayDetected: true } : {}),
        notes: [
          'Rectangles with `.viewport` are relative to the layout viewport; `.document` adds scroll offsets.',
          'Under mobile emulation `window.innerWidth/Height` may be scaled; use `documentClientWidth/Height` (the CSS layout viewport used by media queries) and `visualViewport` for layout analysis.',
          'Hidden nodes are included unless --visible-only is set; use rendered/hasBox/hiddenReason to interpret them.',
          'Cross-origin iframe DOMs are listed in `frames` but not expanded.',
          'A virtual keyboard cannot be simulated; use visualViewport metrics and scrollLock.trapRisk.',
        ],
      },
    };

    report.durationMs = Date.now() - startedAt;
    const redacted = redactReport(report, options.redact);
    return auditAndSanitizeReport(redacted, options.sanitizeInjections);
  } finally {
    if (perfScriptId) {
      await cdp
        .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: perfScriptId })
        .catch(() => {});
    }
    if (storageSeedScriptId) {
      await cdp
        .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: storageSeedScriptId })
        .catch(() => {});
    }
    await cleanupDomRefs(cdp, { timeoutMs: 2_000, signal: undefined }).catch(() => {});
    state.dispose();
    if (disposeGuard) await disposeGuard();
  }
}
