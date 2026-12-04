import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { TOOL_NAME, BROWSER_ENV_KEYS, DEFAULTS } from '../config/constants.js';
import { UsageError, InspectorError } from '../errors/errors.js';
import { sleep } from '../utils/helpers.js';
import {
  normalizeHost,
  validateCdpEndpoint,
  validateBrowserArg,
  validateResolvedHostname,
  validateResolvedTargetUrl,
} from '../security/url-guard.js';
import { loadWebSocketCtor, connectCdp, CdpClient } from './client.js';
import { dataRoot, assertDataPath, ensureRootGitignore } from '../storage/runs.js';

export function browserCandidates(): string[] {
  const candidates: string[] = [];
  for (const envKey of BROWSER_ENV_KEYS) {
    if (process.env[envKey]) candidates.push(process.env[envKey]!);
  }

  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES;
    const programFilesX86 = process.env['PROGRAMFILES(X86)'];
    const localAppData = process.env.LOCALAPPDATA;
    for (const root of [programFiles, programFilesX86]) {
      if (!root) continue;
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
      candidates.push(
        path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      );
    }
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(
        path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    );
  } else {
    candidates.push(
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'microsoft-edge-stable',
      'brave-browser',
    );
  }
  return candidates;
}

export function commandExists(command: string): boolean {
  const which = process.platform === 'win32' ? 'where' : 'which';
  try {
    const result = spawnSync(which, [command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    });
    return result.status === 0 && String(result.stdout ?? '').trim().length > 0;
  } catch {
    return false;
  }
}

function browserKind(executable: string): string {
  return /edge|msedge/i.test(executable)
    ? 'edge'
    : /brave/i.test(executable)
      ? 'brave'
      : /chromium/i.test(executable)
        ? 'chromium'
        : 'chrome';
}

export function findBrowser(explicit?: string): string {
  if (explicit) {
    const hasPathSeparator = explicit.includes('/') || explicit.includes('\\');
    if (hasPathSeparator) {
      const absolute = path.resolve(explicit);
      if (!fs.existsSync(absolute)) {
        throw new InspectorError(`Browser executable not found: ${absolute}`, 'BROWSER_NOT_FOUND');
      }
      if (process.platform === 'win32' && !absolute.toLowerCase().endsWith('.exe')) {
        throw new UsageError(`Browser executable on Windows must be an .exe binary: ${absolute}`);
      }
      return absolute;
    }
    const knownCommands = new Set([
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'microsoft-edge-stable',
      'msedge',
      'brave-browser',
      'chrome',
    ]);
    if (commandExists(explicit)) {
      return explicit;
    }
    if (knownCommands.has(explicit.toLowerCase())) {
      for (const candidate of browserCandidates()) {
        if (!candidate) continue;
        if ((candidate.includes('/') || candidate.includes('\\')) && fs.existsSync(candidate)) {
          if (browserKind(candidate) === browserKind(explicit)) {
            return candidate;
          }
        }
      }
      return explicit;
    }
    throw new UsageError(`Refusing to execute unknown browser command: ${explicit}`);
  }

  for (const candidate of browserCandidates()) {
    if (!candidate) continue;
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (fs.existsSync(candidate)) return candidate;
    } else if (commandExists(candidate)) {
      return candidate;
    }
  }
  throw new InspectorError(
    'No Chromium-based browser found. Install Chrome/Edge/Chromium or pass --browser <path>.',
    'BROWSER_NOT_FOUND',
  );
}

export async function getFreePort(): Promise<number> {
  const server = net.createServer();
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) throw new InspectorError('Could not allocate a local debugging port');
  return port;
}

export async function httpJson(
  url: string,
  {
    method = 'GET',
    timeoutMs = 5_000,
    signal,
  }: { method?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      headers: { accept: 'application/json' },
    });
    const text = await response.text();
    if (!response.ok) {
      throw new InspectorError(
        `HTTP ${response.status} ${response.statusText} from ${url}: ${text.slice(0, 200)}`,
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new InspectorError(`Invalid JSON from ${url}: ${text.slice(0, 200)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

export interface AttachedCdpResult {
  cdp: CdpClient;
  cleanup: () => Promise<void>;
  version: any;
  endpoint: string;
  browserContextId?: string;
  targetId?: string;
  sharedProfile?: boolean;
}

export interface AttachToCdpOptions {
  allowRemoteCdp?: boolean;
  timeoutMs?: number;
  commandTimeoutMs?: number;
  lookup?: (hostname: string, options?: any) => Promise<any>;
  connect?: (wsUrl: string, options?: any) => Promise<any>;
  getJson?: (url: string, options?: any) => Promise<any>;
  sharedProfile?: boolean;
  background?: boolean;
  signal?: AbortSignal;
}

export async function attachToCdp(
  raw: unknown,
  {
    allowRemoteCdp = false,
    timeoutMs = DEFAULTS.timeoutMs,
    commandTimeoutMs = timeoutMs,
    lookup = dnsLookup as any,
    connect = connectCdp,
    getJson = httpJson,
    sharedProfile = false,
    background = true,
    signal,
  }: AttachToCdpOptions = {},
): Promise<AttachedCdpResult> {
  signal?.throwIfAborted();
  const endpoint = validateCdpEndpoint(raw, allowRemoteCdp);
  await validateResolvedHostname(endpoint.hostname, {
    lookup,
    timeoutMs,
    loopbackOnly: !allowRemoteCdp,
    signal,
  });
  signal?.throwIfAborted();
  let version = null;
  let wsEndpoint: URL;
  if (endpoint.protocol === 'ws:' || endpoint.protocol === 'wss:') {
    if (!/^\/devtools\/browser\/[^/]+\/?$/.test(endpoint.pathname)) {
      throw new UsageError('--cdp requires a browser WebSocket endpoint, not a user page endpoint');
    }
    wsEndpoint = endpoint;
  } else {
    const versionUrl = new URL('/json/version', endpoint);
    version = await getJson(versionUrl.toString(), { timeoutMs, signal });
    if (!version?.webSocketDebuggerUrl) {
      throw new InspectorError(
        'CDP browser endpoint is unavailable',
        'CDP_BROWSER_ENDPOINT_REQUIRED',
      );
    }
    wsEndpoint = validateCdpEndpoint(version.webSocketDebuggerUrl, allowRemoteCdp);
    const sameTransport = wsEndpoint.protocol === (endpoint.protocol === 'https:' ? 'wss:' : 'ws:');
    if (
      !sameTransport ||
      normalizeHost(wsEndpoint.hostname) !== normalizeHost(endpoint.hostname) ||
      (wsEndpoint.port || (sameTransport && endpoint.protocol === 'https:' ? '443' : '80')) !==
        (endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80')) ||
      !/^\/devtools\/browser\/[^/]+\/?$/.test(wsEndpoint.pathname)
    ) {
      throw new InspectorError(
        'CDP discovery returned an unexpected browser endpoint',
        'CDP_ENDPOINT_MISMATCH',
      );
    }
  }
  const browserCdp = await connect(wsEndpoint.toString(), {
    connectTimeoutMs: timeoutMs,
    commandTimeoutMs,
    signal,
  });
  const request = (
    method: string,
    params: Record<string, unknown> = {},
    commandOptions: any = {},
  ) => browserCdp.send(method, params, { ...commandOptions, signal });
  let browserContextId: string | undefined;
  let targetId: string | undefined;
  let sessionId: string | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const subscriptions = new Set<() => void>();
  const ownedTargets = new Set<string>();
  const liveOwnedTargets = new Set<string>();
  const failedTargets = new Map<string, string>();
  const popupClosures: Promise<void>[] = [];
  const cleanupOptions = { timeoutMs: Math.min(timeoutMs, 3_000) };
  const closeOwnedTarget = async (id: string) => {
    try {
      const result = await browserCdp.send('Target.closeTarget', { targetId: id }, cleanupOptions);
      if (result.success === false) throw new Error('Browser refused target closure');
      liveOwnedTargets.delete(id);
      failedTargets.delete(id);
    } catch (error: any) {
      if (liveOwnedTargets.has(id))
        failedTargets.set(id, `Could not close owned target ${id}: ${error.message}`);
    }
  };
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      const failures: string[] = [];
      try {
        if (targetId && (liveOwnedTargets.has(targetId) || !ownedTargets.has(targetId))) {
          liveOwnedTargets.add(targetId);
          await closeOwnedTarget(targetId);
        }
        for (let i = 0; i < popupClosures.length; i += 1) await popupClosures[i];
        for (const id of liveOwnedTargets) {
          if (id !== targetId) await closeOwnedTarget(id);
        }
        if (browserContextId && !sharedProfile) {
          try {
            await browserCdp.send(
              'Target.disposeBrowserContext',
              { browserContextId },
              cleanupOptions,
            );
            failedTargets.clear();
          } catch (error: any) {
            failures.push(
              `Could not dispose owned browser context ${browserContextId}: ${error.message}`,
            );
          }
        }
        failures.push(...failedTargets.values());
      } finally {
        for (const off of subscriptions) off();
        subscriptions.clear();
        browserCdp.close();
      }
      if (failures.length) {
        const error: any = new InspectorError(failures.join('; '), 'BROWSER_CLEANUP_FAILED');
        error.cleanupIncomplete = true;
        throw error;
      }
    })();
    return cleanupPromise;
  };
  try {
    signal?.throwIfAborted();
    if (!version) {
      const info = await request('Browser.getVersion');
      version = { Browser: info.product, 'Protocol-Version': info.protocolVersion };
    }
    if (sharedProfile) {
      ({ defaultBrowserContextId: browserContextId } = await request('Target.getBrowserContexts'));
    } else {
      ({ browserContextId } = await request(
        'Target.createBrowserContext',
        {
          disposeOnDetach: true,
        },
        {
          onLateResult: (result: any) => {
            browserContextId = result.browserContextId;
          },
        },
      ));
      signal?.throwIfAborted();
      if (!browserContextId)
        throw new InspectorError(
          'Could not create isolated browser context',
          'CDP_ISOLATION_FAILED',
        );
      await request('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId }).catch(
        () => {},
      );
      await request('Browser.grantPermissions', { permissions: [], browserContextId }).catch(
        () => {},
      );
    }
    signal?.throwIfAborted();
    const closeOwnedPopup = ({ targetInfo }: any) => {
      const id = targetInfo?.targetId;
      if (!id || targetInfo.type !== 'page' || ownedTargets.has(id)) return;
      const owned = sharedProfile
        ? ownedTargets.has(targetInfo.openerId)
        : targetInfo.browserContextId === browserContextId;
      if (!owned) return;
      ownedTargets.add(id);
      liveOwnedTargets.add(id);
      popupClosures.push(closeOwnedTarget(id));
    };
    ({ targetId } = await request(
      'Target.createTarget',
      {
        url: 'about:blank',
        browserContextId,
        background,
      },
      {
        onLateResult: (result: any) => {
          targetId = result.targetId;
        },
      },
    ));
    signal?.throwIfAborted();
    if (!targetId)
      throw new InspectorError('Could not create isolated target', 'CDP_ISOLATION_FAILED');
    ownedTargets.add(targetId);
    liveOwnedTargets.add(targetId);
    subscriptions.add(browserCdp.on('Target.targetCreated', closeOwnedPopup));
    subscriptions.add(browserCdp.on('Target.targetInfoChanged', closeOwnedPopup));
    subscriptions.add(
      browserCdp.on('Target.targetDestroyed', ({ targetId: id }: any) => {
        liveOwnedTargets.delete(id);
        failedTargets.delete(id);
      }),
    );
    await request('Target.setDiscoverTargets', { discover: true });
    ({ sessionId } = await request('Target.attachToTarget', { targetId, flatten: true }));
    signal?.throwIfAborted();
    if (!sessionId)
      throw new InspectorError('Could not attach isolated target', 'CDP_ISOLATION_FAILED');
    const cdp: CdpClient = {
      send: (method: string, params: Record<string, unknown> = {}, commandOptions: any = {}) =>
        browserCdp.send(method, params, { ...commandOptions, sessionId }),
      on: (method: string, handler: (params: any, sessionId?: string) => void) => {
        const off = browserCdp.on(method, (params: any, eventSessionId?: string) => {
          if (eventSessionId === sessionId) handler(params, eventSessionId);
        });
        subscriptions.add(off as any);
        return () => {
          subscriptions.delete(off as any);
          return (off as any)();
        };
      },
      close: () => {
        void cleanup().catch(() => {});
      },
      socket: browserCdp.socket,
    };
    return {
      cdp,
      cleanup,
      version,
      endpoint: wsEndpoint.toString(),
      browserContextId,
      targetId,
      sharedProfile,
    };
  } catch (error: any) {
    await cleanup();
    if (error.cdpReplyMissing && (sharedProfile || !browserContextId)) {
      const allocation =
        error.cdpReplyMissing === 'Target.createTarget' ? 'target' : 'browser context';
      const failure: any = new InspectorError(
        `Could not confirm owned ${allocation} allocation: no reply received; cleanup may be incomplete. ${error.message}`,
        'BROWSER_CLEANUP_FAILED',
      );
      failure.cleanupIncomplete = true;
      throw failure;
    }
    throw error;
  }
}

export interface LaunchedBrowserResult {
  child: ChildProcess;
  port: number;
  tempDir: string;
  executable: string;
  version: any;
  endpoint: string;
  cdp: CdpClient;
  cleanup: () => Promise<void>;
  getStderr: () => string;
}

export async function launchBrowser(
  options: any,
  log: (msg: string) => void = () => {},
): Promise<LaunchedBrowserResult> {
  // Keep this check before process/profile allocation for direct API callers.
  await validateResolvedTargetUrl(options.url, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  await loadWebSocketCtor();
  const extraBrowserArgs = options.extraBrowserArgs ?? [];
  if (!Array.isArray(extraBrowserArgs)) throw new UsageError('Browser arguments must be an array');
  extraBrowserArgs.forEach(validateBrowserArg);
  const executable = findBrowser(options.browser);
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), `${TOOL_NAME}-`));
  try {
    options.signal?.throwIfAborted();
    return await launchProfile({ ...options, browser: executable }, tempDir, false, log);
  } catch (error) {
    await removeTempDir(tempDir);
    throw error;
  }
}

async function launchProfile(
  options: any,
  directory: string,
  persistent: boolean,
  log: (msg: string) => void,
): Promise<LaunchedBrowserResult> {
  options.signal?.throwIfAborted();
  const executable = findBrowser(options.browser);
  const port = await getFreePort();
  const tempDir = directory;
  let child: ChildProcess | undefined;
  let attached: AttachedCdpResult | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      const mustStop =
        !persistent ||
        !options.headed ||
        !attached ||
        Boolean(options.login && !options.explicitHeaded);
      let attachmentError: any;
      try {
        if (mustStop) {
          await attached?.cdp.send('Browser.close', {}, { timeoutMs: 3_000 }).catch(() => {});
        }
        try {
          await attached?.cleanup();
        } catch (error) {
          attachmentError = error;
        }
      } finally {
        try {
          if (mustStop) await stopBrowser(child, persistent ? 3_000 : 500);
          else if (attachmentError) throw attachmentError;
        } finally {
          if (!persistent) await removeTempDir(tempDir);
        }
      }
    })();
    return cleanupPromise;
  };
  let stderr = '';
  try {
    options.signal?.throwIfAborted();
    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${tempDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      `--window-size=${options.viewport.width},${options.viewport.height}`,
    ];
    if (!persistent) {
      args.push(
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-extensions',
        '--disable-default-apps',
        '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,DownloadBubble,DownloadBubbleV2',
        '--deny-permission-prompts',
        '--metrics-recording-only',
        '--password-store=basic',
        '--use-mock-keychain',
      );
    } else {
      args.push('--disable-features=CalculateNativeWinOcclusion');
      // Keep headed and headless managed runs on the same mock keychain: no login-keychain prompts or hangs.
      if (process.platform === 'darwin') args.push('--use-mock-keychain');
      if (
        process.platform === 'linux' &&
        (!process.env.DBUS_SESSION_BUS_ADDRESS ||
          !/^(?:unix|tcp):/.test(process.env.DBUS_SESSION_BUS_ADDRESS))
      ) {
        args.push('--password-store=basic');
      }
    }
    if (!options.headed) args.push('--disable-gpu');
    if (!options.headed) args.unshift('--headless=new');
    if (options.noSandbox) args.unshift('--no-sandbox');
    if (options.ignoreCertificateErrors) args.unshift('--ignore-certificate-errors');
    if (options.noProxy) args.unshift('--no-proxy-server');
    if (options.hideScrollbars) args.unshift('--hide-scrollbars');
    for (const extra of options.extraBrowserArgs ?? []) args.push(extra);
    args.push('about:blank');

    log(`Launching ${executable}`);
    child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: !options.headed,
      detached:
        Boolean(persistent && options.headed && !(options.login && !options.explicitHeaded)) ||
        process.platform !== 'win32',
    });
    let spawnError: any;
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    child.stdout?.on('data', () => {});
    child.on('error', (error) => {
      spawnError = error;
    });

    const startTimeout = Math.min(Math.max(options.timeoutMs, 30_000), 45_000);
    const deadline = Date.now() + startTimeout;
    let version: any;
    let lastProbeError: any;
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      if (spawnError || child.exitCode !== null || child.signalCode !== null) {
        throw new InspectorError(
          `Browser exited during startup (${spawnError?.code || child.signalCode || child.exitCode}).\n${stderr.slice(-2_000)}`,
          'BROWSER_START_FAILED',
        );
      }
      try {
        version = await httpJson(`http://127.0.0.1:${port}/json/version`, {
          timeoutMs: Math.min(2_500, Math.max(1, deadline - Date.now())),
          signal: options.signal,
        });
        break;
      } catch (probeError: any) {
        lastProbeError = probeError;
        options.signal?.throwIfAborted();
        await sleep(150, options.signal);
      }
    }
    if (!version) {
      throw new InspectorError(
        `Browser did not expose DevTools within ${startTimeout}ms (${lastProbeError?.message || 'no response'}).\n${stderr.slice(-2_000)}`,
        'BROWSER_START_TIMEOUT',
      );
    }
    attached = await attachToCdp(`http://127.0.0.1:${port}`, {
      timeoutMs: startTimeout,
      commandTimeoutMs: options.timeoutMs,
      sharedProfile: persistent,
      // Activate freshly launched headless tabs so compositor surface captures don't throttle behind about:blank.
      background: Boolean(options.headed && !options.login),
      signal: options.signal,
    });
    if (persistent && options.headed && !(options.login && !options.explicitHeaded)) {
      const devToolsFile = path.join(tempDir, 'DevToolsActivePort');
      if (!fs.existsSync(devToolsFile)) {
        const pathname = new URL(attached.endpoint).pathname;
        await fsp
          .writeFile(devToolsFile, `${port}\n${pathname}\n`, { encoding: 'utf8', mode: 0o600 })
          .catch(() => {});
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
    return {
      child,
      port,
      tempDir,
      executable,
      version,
      endpoint: attached.endpoint,
      cdp: attached.cdp,
      cleanup,
      getStderr: () => stderr,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function readDevToolsEndpoint(directory: string): Promise<string | null> {
  const file = path.join(directory, 'DevToolsActivePort');
  const stat = await fsp.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 1_024) return null;
  const text = await fsp.readFile(file, 'utf8').catch(() => '');
  const match = /^(\d{1,5})\r?\n(\/devtools\/browser\/[a-zA-Z0-9_-]+)\r?\n?$/.exec(text);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65_535) return null;
  return `ws://127.0.0.1:${match[1]}${match[2]}`;
}

function personalProfiles(): Array<{ kind: string; directory: string }> {
  const home = os.homedir();
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const folders =
    process.platform === 'win32'
      ? [
          ['chrome', 'Google/Chrome/User Data'],
          ['edge', 'Microsoft/Edge/User Data'],
          ['chromium', 'Chromium/User Data'],
          ['brave', 'BraveSoftware/Brave-Browser/User Data'],
        ]
      : process.platform === 'darwin'
        ? [
            ['chrome', 'Google/Chrome'],
            ['edge', 'Microsoft Edge'],
            ['chromium', 'Chromium'],
            ['brave', 'BraveSoftware/Brave-Browser'],
          ]
        : [
            ['chrome', 'google-chrome'],
            ['edge', 'microsoft-edge'],
            ['chromium', 'chromium'],
            ['brave', 'BraveSoftware/Brave-Browser'],
          ];
  return folders.map(([kind, folder]) => ({ kind, directory: path.join(base, folder) }));
}

export function getManagedProfileInfo(explicitBrowser?: string): {
  profileId: string;
  profileDirectory: string;
  executable: string;
} {
  const executable = findBrowser(explicitBrowser);
  const kind = browserKind(executable);
  const hash = createHash('sha256')
    .update(process.platform === 'win32' ? executable.toLowerCase() : executable)
    .digest('hex')
    .slice(0, 12);
  const profileId = `managed-${kind}-${hash}`;
  const base = dataRoot();
  const profileDirectory = path.join(base, 'profiles', profileId, 'browser');
  return { profileId, profileDirectory, executable };
}

function isLoopbackPortOpen(port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function acquireProfileLock(
  lockPath: string,
  options: {
    signal?: AbortSignal;
    waitMs?: number;
    lockWaitMs?: number;
    busyMessage: string;
  },
): Promise<{ handle: fsp.FileHandle; lockState: 'acquired' | 'reclaimed-stale' }> {
  const waitMs = options.waitMs ?? options.lockWaitMs ?? 3500;
  const deadline = Date.now() + waitMs;
  let reclaimedStale = false;

  while (true) {
    options.signal?.throwIfAborted();

    let lock: fsp.FileHandle | null = null;
    try {
      lock = await fsp.open(lockPath, 'wx', 0o600);
    } catch (error: any) {
      if (error.code !== 'EEXIST') throw error;
    }

    if (lock) {
      try {
        await lock.writeFile(String(process.pid));
        await lock.datasync().catch(() => {});
        return { handle: lock, lockState: reclaimedStale ? 'reclaimed-stale' : 'acquired' };
      } catch (writeError) {
        try {
          await lock.close().catch(() => {});
        } finally {
          await fsp.rm(lockPath, { force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
        }
        throw writeError;
      }
    }

    const stat = await fsp.lstat(lockPath).catch(() => null);
    const content = await fsp.readFile(lockPath, 'utf8').catch(() => null);

    if (content !== null) {
      const trimmed = content.trim();
      if (/^\d+$/.test(trimmed)) {
        const pid = Number(trimmed);
        if (pid > 0 && pid !== process.pid) {
          let isDead = false;
          try {
            process.kill(pid, 0);
          } catch (err: any) {
            if (err.code === 'ESRCH') isDead = true;
          }
          if (isDead) {
            const verify = await fsp.readFile(lockPath, 'utf8').catch(() => null);
            if (verify?.trim() === trimmed) {
              const removed = await fsp
                .rm(lockPath, { force: true, maxRetries: 4, retryDelay: 100 })
                .then(() => !fs.existsSync(lockPath))
                .catch(() => false);
              if (removed && Date.now() < deadline) {
                reclaimedStale = true;
                continue;
              }
            }
          }
        }
      }
      if (trimmed === '' && stat !== null && Date.now() - stat.mtimeMs > 30_000) {
        const verify = await fsp.readFile(lockPath, 'utf8').catch(() => null);
        if (verify?.trim() === '') {
          const removed = await fsp
            .rm(lockPath, { force: true, maxRetries: 4, retryDelay: 100 })
            .then(() => !fs.existsSync(lockPath))
            .catch(() => false);
          if (removed && Date.now() < deadline) {
            reclaimedStale = true;
            continue;
          }
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new InspectorError(options.busyMessage, 'BROWSER_PROFILE_BUSY');
    }

    await sleep(Math.min(250, Math.max(1, deadline - Date.now())), options.signal);
  }
}

export async function clearManagedSession(
  options: any = {},
  log: (msg: string) => void = () => {},
): Promise<{ profileId: string; profileDirectory: string; cleared: boolean }> {
  const { profileId, profileDirectory } = getManagedProfileInfo(options.browser);
  const base = dataRoot();
  await assertDataPath(base, profileDirectory);
  const lockPath = path.join(base, 'profiles', profileId, 'inspection.lock');
  await fsp.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const { handle: lock } = await acquireProfileLock(lockPath, {
    signal: options.signal,
    waitMs: options.lockWaitMs ?? 3500,
    busyMessage: `Cannot clear session: managed profile ${profileId} is currently in use. Retry after closing active browser or removing stale lock ${lockPath}.`,
  });
  let cleared = false;
  try {
    options.signal?.throwIfAborted();
    const endpoint = await readDevToolsEndpoint(profileDirectory);
    if (endpoint) {
      const connect = options.connect ?? connectCdp;
      let wasOpen = false;
      try {
        const browserCdp = await connect(endpoint, {
          commandTimeoutMs: Math.min(options.timeoutMs ?? 5_000, 3_000),
          signal: options.signal,
        });
        wasOpen = true;
        try {
          await browserCdp.send('Browser.close', {}, { timeoutMs: 2_000 }).catch(() => {});
        } finally {
          browserCdp.close();
        }
      } catch {
        options.signal?.throwIfAborted();
      }
      if (wasOpen) {
        const port = Number(new URL(endpoint).port);
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          if (!(await readDevToolsEndpoint(profileDirectory))) break;
          if (!Number.isInteger(port) || port <= 0 || !(await isLoopbackPortOpen(port, 200))) {
            break;
          }
          await sleep(100, options.signal);
        }
        await sleep(100, options.signal);
      }
    }
    if (fs.existsSync(profileDirectory)) {
      try {
        await removeTempDir(profileDirectory);
      } catch {
        await fsp.rm(profileDirectory, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 200,
        });
      }
      cleared = true;
    }
  } finally {
    try {
      await lock.close();
    } finally {
      await fsp.rm(lockPath, { force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
    }
  }
  log(`Cleared session data for managed profile ${profileId}`);
  return { profileId, profileDirectory, cleared };
}

export async function acquireBrowser(options: any, log: (msg: string) => void): Promise<any> {
  options.signal?.throwIfAborted();
  if (options.cdp) {
    const attached = await attachToCdp(options.cdp, options);
    const id = createHash('sha256').update(attached.endpoint).digest('hex').slice(0, 12);
    return {
      ...attached,
      profileId: `cdp-${id}`,
      browserMode: options.private ? 'private' : 'isolated-cdp',
      reused: true,
      devToolsEndpointPresent: true,
      lockState: 'none',
    };
  }
  if (options.private) {
    return {
      ...(await launchBrowser(options, log)),
      browserMode: 'private',
      reused: false,
      devToolsEndpointPresent: false,
      lockState: 'none',
    };
  }
  const executable = findBrowser(options.browser);
  if (!options.managed) {
    for (const { kind, directory } of personalProfiles()) {
      options.signal?.throwIfAborted();
      if (options.browser && kind !== browserKind(executable)) continue;
      const endpoint = await readDevToolsEndpoint(directory);
      if (!endpoint) continue;
      log(`Requesting authorized ${kind} access; approve the browser's native prompt if shown`);
      try {
        const realDirectory = await fsp.realpath(directory);
        const lease = await attachToCdp(endpoint, {
          timeoutMs: options.timeoutMs,
          sharedProfile: true,
          signal: options.signal,
        });
        const id = createHash('sha256')
          .update(`${realDirectory}\0${lease.browserContextId ?? 'default'}`)
          .digest('hex')
          .slice(0, 12);
        log(
          'Using the browser-selected personal profile in a new background tab; existing tabs are not inspected',
        );
        return {
          ...lease,
          profileId: `personal-${kind}-${id}`,
          browserMode: 'personal',
          profileDirectory: realDirectory,
          reused: true,
          devToolsEndpointPresent: true,
          lockState: 'none',
        };
      } catch (error: any) {
        if (error.cleanupIncomplete) throw error;
        options.signal?.throwIfAborted();
        log(
          `Personal ${kind} endpoint unavailable or access not approved; trying the next authorized endpoint or dedicated profile`,
        );
      }
    }
  }
  const { profileId, profileDirectory } = getManagedProfileInfo(options.browser);
  const base = dataRoot();
  await assertDataPath(base, profileDirectory);
  await ensureRootGitignore(base);
  await fsp.mkdir(profileDirectory, { recursive: true, mode: 0o700 });
  const lockPath = path.join(base, 'profiles', profileId, 'inspection.lock');
  const { handle: lock, lockState } = await acquireProfileLock(lockPath, {
    signal: options.signal,
    waitMs: options.lockWaitMs ?? 3500,
    busyMessage: `Managed profile is in use. Retry; after a forced exit, check and remove only ${lockPath}`,
  });
  let lease: any;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      try {
        await lease?.cleanup();
      } finally {
        try {
          await lock.close();
        } finally {
          await fsp.rm(lockPath, { force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
        }
      }
    })());
  try {
    options.signal?.throwIfAborted();
    const endpoint = await readDevToolsEndpoint(profileDirectory);
    if (endpoint) {
      lease = await attachToCdp(endpoint, {
        ...options,
        sharedProfile: true,
        background: !options.login,
        timeoutMs: Math.min(options.timeoutMs, 1_500),
        commandTimeoutMs: options.timeoutMs,
      }).catch(async (error: any) => {
        if (error.cleanupIncomplete) throw error;
        options.signal?.throwIfAborted();
        await fsp
          .rm(path.join(profileDirectory, 'DevToolsActivePort'), { force: true })
          .catch(() => {});
        return null;
      });
    }
    const reused = Boolean(lease);
    log(
      `${reused ? 'Reusing' : 'Using'} dedicated managed profile ${profileId}; logins are independent of your personal browser`,
    );
    if (!lease)
      lease = await launchProfile({ ...options, browser: executable }, profileDirectory, true, log);
    const devToolsEndpointPresent =
      reused || fs.existsSync(path.join(profileDirectory, 'DevToolsActivePort'));
    return {
      ...lease,
      cleanup,
      executable,
      profileDirectory,
      profileId,
      browserMode: 'managed',
      reused,
      devToolsEndpointPresent,
      lockState,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function stopBrowser(child?: ChildProcess, graceMs = 500): Promise<void> {
  if (!child?.pid) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const waitForExit = (timeoutMs: number) =>
    new Promise<void>((resolve) => {
      if (exited()) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        child.off('exit', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      child.once('exit', done);
    });
  const kill = (signal: NodeJS.Signals) => {
    if (exited()) return;
    try {
      if (process.platform === 'win32') {
        const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10_000,
        });
        if (result.error || result.status !== 0) {
          return (
            result.error?.message ||
            String(result.stderr || result.stdout).trim() ||
            `taskkill exited ${result.status}`
          );
        }
      } else {
        try {
          process.kill(-child.pid!, signal);
        } catch {
          child.kill(signal);
        }
      }
    } catch (error: any) {
      try {
        if (!exited() && !child.kill(signal)) return error.message;
      } catch (fallbackError: any) {
        return fallbackError.message;
      }
    }
  };
  await waitForExit(graceMs);
  let failure: string | undefined;
  if (!exited()) {
    failure = kill('SIGTERM');
    await waitForExit(2_000);
  }
  if (!exited()) {
    failure = kill('SIGKILL');
    await waitForExit(1_000);
  }
  if (!exited()) {
    throw new InspectorError(
      `Could not stop owned browser PID ${child.pid}: ${failure || 'process did not exit'}`,
      'BROWSER_CLEANUP_FAILED',
    );
  }
}

export async function removeTempDir(dir?: string): Promise<void> {
  if (!dir) return;
  let failure: any;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      return;
    } catch (error) {
      failure = error;
      if (attempt < 3) await sleep(250 * (attempt + 1));
    }
  }
  throw new InspectorError(
    `Could not remove owned temporary directory ${dir}: ${failure.message}`,
    'BROWSER_CLEANUP_FAILED',
  );
}
