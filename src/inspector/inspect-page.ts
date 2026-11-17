import { sleep, logInfo } from '../utils/helpers.js';
import { redactUrl, redactReport } from '../security/redaction.js';
import { auditAndSanitizeReport } from '../security/prompt-injection.js';
import {
  validateResolvedTargetUrl,
  validateTargetUrl,
  isPrivateHost,
} from '../security/url-guard.js';
import { InspectorError } from '../errors/errors.js';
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

  const rawCookies = await cdp.send('Network.getCookies').catch(() => ({ cookies: [] }));
  const initialCookieCount = rawCookies.cookies?.length ?? 0;
  const initialUrlRaw = await evaluate(cdp, 'location.href', options).catch(() =>
    targetUrl.toString(),
  );
  const initialUrl = String(initialUrlRaw || targetUrl.toString());
  const readAuthStorageKeys = async (): Promise<string[]> => {
    const res = await evaluate(
      cdp,
      `(() => {
        try {
          const keys = [...Object.keys(localStorage), ...Object.keys(sessionStorage)];
          return keys.filter((k) => /token|auth|jwt|session|user|id_token|access_token/i.test(k));
        } catch { return []; }
      })()`,
      options,
    ).catch(() => []);
    return Array.isArray(res) ? res.map(String) : [];
  };
  const initialAuthStorageKeys = new Set(await readAuthStorageKeys());

  const startTime = Date.now();
  const timeoutMs = options.timeoutMs;
  let done = false;

  const stdin = process.stdin;
  let onData: ((chunk: Buffer) => void) | undefined;
  if (stdin && typeof stdin.on === 'function') {
    onData = (chunk: Buffer) => {
      const str = chunk.toString();
      if (str.includes('\r') || str.includes('\n')) {
        done = true;
        logInfo(options, 'User signaled login completion via terminal Enter key.');
      }
    };
    try {
      stdin.on('data', onData);
      stdin.resume?.();
    } catch {
      // stdin might not be resumeable in some non-interactive environments
    }
  }

  try {
    while (!done && Date.now() - startTime < timeoutMs) {
      options.signal?.throwIfAborted();
      await sleep(1_000, options.signal);
      options.signal?.throwIfAborted();

      // Check URL change away from auth/login
      const currentUrlRaw = await evaluate(cdp, 'location.href', options).catch(() => null);
      if (currentUrlRaw) {
        const currentUrl = String(currentUrlRaw);
        if (
          currentUrl !== initialUrl &&
          !/(?:login|signin|sign-in|oauth|auth|accounts\.google|authorize)/i.test(currentUrl)
        ) {
          logInfo(options, `Detected navigation to post-login URL: ${redactUrl(currentUrl)}`);
          done = true;
          break;
        }
      }

      // Check cookies growth
      const currentCookieRes = await cdp.send('Network.getCookies').catch(() => ({ cookies: [] }));
      const currentCookies = currentCookieRes.cookies ?? [];
      const hasAuthCookie = currentCookies.some((c: any) =>
        /session|auth|token|jwt|sid|login|user|logged/i.test(c.name),
      );
      if (currentCookies.length > initialCookieCount && hasAuthCookie) {
        logInfo(options, 'Detected authenticated session cookies.');
        done = true;
        break;
      }

      // Check localStorage / sessionStorage for newly added auth tokens
      const currentAuthStorageKeys = await readAuthStorageKeys();
      if (currentAuthStorageKeys.some((k) => !initialAuthStorageKeys.has(k))) {
        logInfo(options, 'Detected authentication tokens in web storage.');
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
    await sleep(1_500, options.signal).catch(() => {});
    await waitForLoad(state, options, warnings).catch(() => {});
    await waitForNetworkIdle(state, options).catch(() => {});
  }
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

  // 2. Behavioral Redirect Heuristics
  let parsedFinal: URL | null = null;
  try {
    parsedFinal = new URL(finalUrl);
  } catch {}

  const targetPath = targetUrl.pathname;
  const targetHost = targetUrl.hostname;
  const finalPath = parsedFinal?.pathname ?? '';
  const finalHost = parsedFinal?.hostname ?? '';

  const isTargetLogin = /(?:login|signin|sign-in|auth)/i.test(targetPath);
  const isFinalLogin =
    /(?:^|\/)(login|signin|sign-in|auth|authenticate|sso|oauth|accounts)(?:\/|$|\.|\?)/i.test(
      finalPath,
    );
  const isThirdPartyAuthHost =
    /(?:accounts\.google\.com|login\.microsoftonline\.com|auth0\.com|okta\.com|clerk\.)/i.test(
      finalHost,
    );

  if (!isTargetLogin && (isFinalLogin || (isThirdPartyAuthHost && finalHost !== targetHost))) {
    return {
      status: 'unauthenticated',
      reason: `Redirected to authentication page: ${redactUrl(finalUrl)}`,
    };
  }

  // 3. DOM / Form Heuristics (Password / Sign-in form detection on non-login targets)
  const forms = probe?.forms?.items ?? [];
  const isPasswordControl = (ctrl: any) =>
    ctrl &&
    ctrl.rendered !== false &&
    (ctrl.type === 'password' || /password/i.test(ctrl.name ?? ''));
  const hasPasswordInput = forms.some(
    (f: any) => isPasswordControl(f) || (f?.inputs ?? []).some(isPasswordControl),
  );
  const interactiveHasPassword = (probe?.interactive?.items ?? []).some(isPasswordControl);

  if (!isTargetLogin && (hasPasswordInput || interactiveHasPassword)) {
    return {
      status: 'unauthenticated',
      reason: 'Unauthenticated sign-in form with password input detected',
    };
  }

  // 4. Token & Storage Inspection
  const localKeys = probe?.storage?.localStorage?.entries?.map((e: any) => e.key) ?? [];
  const sessionKeys = probe?.storage?.sessionStorage?.entries?.map((e: any) => e.key) ?? [];
  const allStorageKeys = [...localKeys, ...sessionKeys];
  const hasAuthToken = allStorageKeys.some((k: string) =>
    /token|auth|jwt|session|access_token|id_token/i.test(k),
  );
  const cookieList = cookies?.entries ?? cookies?.items ?? [];
  const hasAuthCookie = cookieList.some((c: any) =>
    /session|auth|token|jwt|sid|logged/i.test(c.name ?? ''),
  );

  if (hasAuthToken || hasAuthCookie) {
    return { status: 'authenticated' };
  }

  return { status: 'unknown' };
}

export async function inspectPage(cdp: CdpClient, options: any, browserInfo?: any): Promise<any> {
  const warnings: string[] = [];
  const startedAt = Date.now();
  const state = attachCaptureHandlers(cdp, options);

  let disposeGuard: (() => Promise<void>) | null = null;
  let perfScriptId: string | null = null;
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
    perfScriptId = await installPerformanceObservers(cdp, warnings);
    const initialFrame = await cdp.send('Page.getFrameTree');
    state.mainFrameId = initialFrame.frameTree?.frame?.id ?? null;
    const targetUrl = await validateResolvedTargetUrl(options.url, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    logInfo(options, `Navigating to ${redactUrl(targetUrl.toString())}`);
    const navigation = await cdp.send('Page.navigate', { url: targetUrl.toString() });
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
      if (!found) warnings.push(`Selector did not appear before timeout: ${options.waitFor}`);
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
    if (isPrivateHost(parsedFinalUrl.hostname)) {
      warnings.push('Target is a private/loopback host; only inspect trusted applications.');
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
    const performanceInfo = await collectPerformance(cdp, probe.page, warnings);
    const cookies = options.showCookies
      ? await collectCookies(cdp, finalUrl, options)
      : await collectCookies(cdp, finalUrl, { ...options, showCookies: false });
    const a11y = await collectA11y(cdp, options, warnings);
    const frames = await collectFrameTree(cdp, warnings);
    options.signal?.throwIfAborted();
    const screenshots = await takeScreenshot(cdp, options, warnings);
    options.signal?.throwIfAborted();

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
      auth,
      target: {
        requestedUrl: targetUrl.toString(),
        finalUrl,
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
    await cleanupDomRefs(cdp, { timeoutMs: 2_000, signal: undefined }).catch(() => {});
    state.dispose();
    if (disposeGuard) await disposeGuard();
  }
}
