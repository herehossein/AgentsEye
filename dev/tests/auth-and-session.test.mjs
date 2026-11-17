import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  detectAuthStatus,
  clearManagedSession,
  getManagedProfileInfo,
  minimalSummary,
  formatText,
} from '../../dist/agentsEye.mjs';

const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));

// ---------------------------------------------------------------------------
// 1. CLI parser for --login and --interactive-login
// ---------------------------------------------------------------------------

test('parseArgs: --login sets login: true, implies managed: true and headed: true', () => {
  const parsed = parseArgs(['https://example.com', '--login']);
  assert.equal(parsed.login, true);
  assert.equal(parsed.managed, true);
  assert.equal(parsed.headed, true);
  assert.equal(parsed.url, 'https://example.com');
});

test('parseArgs: --interactive-login alias sets login: true, implies managed: true and headed: true', () => {
  const parsed = parseArgs(['https://example.com', '--interactive-login']);
  assert.equal(parsed.login, true);
  assert.equal(parsed.managed, true);
  assert.equal(parsed.headed, true);
  assert.equal(parsed.url, 'https://example.com');
});

test('parseArgs: --login sets default timeoutMs to 120,000ms when not explicitly specified', () => {
  const parsedLogin = parseArgs(['https://example.com', '--login']);
  assert.equal(parsedLogin.timeoutMs, 120000);

  const parsedInteractive = parseArgs(['https://example.com', '--interactive-login']);
  assert.equal(parsedInteractive.timeoutMs, 120000);
});

test('parseArgs: --login preserves explicit --timeout value', () => {
  const parsedAfter = parseArgs(['https://example.com', '--login', '--timeout', '45000']);
  assert.equal(parsedAfter.timeoutMs, 45000);

  const parsedBefore = parseArgs(['https://example.com', '--timeout', '45000', '--login']);
  assert.equal(parsedBefore.timeoutMs, 45000);

  const parsedInteractive = parseArgs([
    'https://example.com',
    '--interactive-login',
    '--timeout',
    '45000',
  ]);
  assert.equal(parsedInteractive.timeoutMs, 45000);
});

test('parseArgs: rejects --login combined with --private, --incognito, or --cdp', () => {
  for (const flag of ['--private', '--incognito']) {
    assert.throws(
      () => parseArgs(['https://example.com', '--login', flag]),
      (err) => {
        assert.equal(err.name, 'UsageError');
        assert.equal(err.exitCode, 2);
        assert.match(
          err.message,
          /--login cannot be combined with --private\/--incognito or --cdp/,
        );
        return true;
      },
    );

    assert.throws(
      () => parseArgs(['https://example.com', '--interactive-login', flag]),
      (err) => {
        assert.equal(err.name, 'UsageError');
        assert.equal(err.exitCode, 2);
        assert.match(
          err.message,
          /--login cannot be combined with --private\/--incognito or --cdp/,
        );
        return true;
      },
    );
  }

  assert.throws(
    () =>
      parseArgs([
        'https://example.com',
        '--login',
        '--cdp',
        'ws://127.0.0.1:9222/devtools/browser/abc',
      ]),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--login cannot be combined with --private\/--incognito or --cdp/,
      );
      return true;
    },
  );

  assert.throws(
    () =>
      parseArgs([
        'https://example.com',
        '--interactive-login',
        '--cdp',
        'ws://127.0.0.1:9222/devtools/browser/abc',
      ]),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--login cannot be combined with --private\/--incognito or --cdp/,
      );
      return true;
    },
  );
});

test('CLI subprocess exits with code 2 when --login is combined with --private or --cdp', () => {
  const resPrivate = spawnSync(
    process.execPath,
    [bundle, 'https://example.com', '--login', '--private'],
    { encoding: 'utf8' },
  );
  assert.equal(resPrivate.status, 2);
  assert.match(
    resPrivate.stderr,
    /--login cannot be combined with --private\/--incognito or --cdp/,
  );

  const resCdp = spawnSync(
    process.execPath,
    [bundle, 'https://example.com', '--login', '--cdp', 'ws://127.0.0.1:9222/test'],
    { encoding: 'utf8' },
  );
  assert.equal(resCdp.status, 2);
  assert.match(
    resCdp.stderr,
    /--login cannot be combined with --private\/--incognito or --cdp/,
  );
});

// ---------------------------------------------------------------------------
// 2. CLI parser for --clear-session
// ---------------------------------------------------------------------------

test('parseArgs: --clear-session with target URL sets clearSession: true and url', () => {
  const parsed = parseArgs(['https://example.com', '--clear-session']);
  assert.equal(parsed.clearSession, true);
  assert.equal(parsed.url, 'https://example.com');
});

test('parseArgs: standalone --clear-session without URL sets url: null and does not throw', () => {
  const parsed = parseArgs(['--clear-session']);
  assert.equal(parsed.clearSession, true);
  assert.equal(parsed.url, null);
});

test('parseArgs: rejects --clear-session combined with --private, --incognito, or --cdp', () => {
  for (const flag of ['--private', '--incognito']) {
    assert.throws(
      () => parseArgs(['--clear-session', flag]),
      (err) => {
        assert.equal(err.name, 'UsageError');
        assert.equal(err.exitCode, 2);
        assert.match(
          err.message,
          /--clear-session cannot be combined with --private\/--incognito or --cdp/,
        );
        return true;
      },
    );

    assert.throws(
      () => parseArgs(['https://example.com', '--clear-session', flag]),
      (err) => {
        assert.equal(err.name, 'UsageError');
        assert.equal(err.exitCode, 2);
        assert.match(
          err.message,
          /--clear-session cannot be combined with --private\/--incognito or --cdp/,
        );
        return true;
      },
    );
  }

  assert.throws(
    () => parseArgs(['--clear-session', '--cdp', 'ws://127.0.0.1:9222/test']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--clear-session cannot be combined with --private\/--incognito or --cdp/,
      );
      return true;
    },
  );

  assert.throws(
    () => parseArgs(['https://example.com', '--clear-session', '--cdp', 'ws://127.0.0.1:9222/test']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--clear-session cannot be combined with --private\/--incognito or --cdp/,
      );
      return true;
    },
  );
});

test('parseArgs: rejects --clear-session on non-inspect commands', () => {
  assert.throws(
    () => parseArgs(['clean', 'some-id', '--clear-session']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--private\/--incognito, --managed, --login, and --clear-session are only available for inspection/,
      );
      return true;
    },
  );

  assert.throws(
    () => parseArgs(['runs', '--clear-session']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.equal(err.exitCode, 2);
      assert.match(
        err.message,
        /--private\/--incognito, --managed, --login, and --clear-session are only available for inspection/,
      );
      return true;
    },
  );
});

test('CLI subprocess exits with code 2 when --clear-session is combined with --private or --cdp', () => {
  const resPrivate = spawnSync(
    process.execPath,
    [bundle, '--clear-session', '--private'],
    { encoding: 'utf8' },
  );
  assert.equal(resPrivate.status, 2);
  assert.match(
    resPrivate.stderr,
    /--clear-session cannot be combined with --private\/--incognito or --cdp/,
  );

  const resCdp = spawnSync(
    process.execPath,
    [bundle, '--clear-session', '--cdp', 'ws://127.0.0.1:9222/test'],
    { encoding: 'utf8' },
  );
  assert.equal(resCdp.status, 2);
  assert.match(
    resCdp.stderr,
    /--clear-session cannot be combined with --private\/--incognito or --cdp/,
  );
});

// ---------------------------------------------------------------------------
// 3. detectAuthStatus from src/inspector/inspect-page.ts
// ---------------------------------------------------------------------------

test('detectAuthStatus: catches 401 HTTP status code as status: "unauthenticated"', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/api/private'),
    finalUrl: 'https://example.com/api/private',
    httpStatus: 401,
    networkEntries: [],
    probe: {},
    cookies: {},
  });
  assert.equal(result.status, 'unauthenticated');
  assert.equal(result.reason, 'HTTP 401 Unauthorized');
});

test('detectAuthStatus: catches 403 HTTP status code as status: "unauthenticated"', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/admin/dashboard'),
    finalUrl: 'https://example.com/admin/dashboard',
    httpStatus: 403,
    networkEntries: [],
    probe: {},
    cookies: {},
  });
  assert.equal(result.status, 'unauthenticated');
  assert.equal(result.reason, 'HTTP 403 Forbidden');
});

test('detectAuthStatus: catches 401/403 in network document entries as status: "unauthenticated"', () => {
  const resDoc401 = detectAuthStatus({
    targetUrl: new URL('https://example.com/resource'),
    finalUrl: 'https://example.com/resource',
    httpStatus: null,
    networkEntries: [{ status: 401, resourceType: 'Document' }],
    probe: {},
    cookies: {},
  });
  assert.equal(resDoc401.status, 'unauthenticated');
  assert.equal(resDoc401.reason, 'HTTP 401 Unauthorized');

  const resNav403 = detectAuthStatus({
    targetUrl: new URL('https://example.com/resource'),
    finalUrl: 'https://example.com/resource',
    httpStatus: null,
    networkEntries: [{ status: 403, initiatorType: 'navigation' }],
    probe: {},
    cookies: {},
  });
  assert.equal(resNav403.status, 'unauthenticated');
  assert.equal(resNav403.reason, 'HTTP 403 Forbidden');
});

test('detectAuthStatus: catches redirection from protected URL to an auth/login endpoint as status: "unauthenticated"', () => {
  const loginEndpoints = [
    'https://example.com/login',
    'https://example.com/signin',
    'https://example.com/sign-in',
    'https://example.com/auth',
    'https://example.com/authenticate',
    'https://example.com/oauth/authorize',
    'https://example.com/sso',
    'https://example.com/accounts/login',
  ];

  for (const endpoint of loginEndpoints) {
    const result = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: endpoint,
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {},
    });
    assert.equal(result.status, 'unauthenticated', `Failed for endpoint: ${endpoint}`);
    assert.equal(result.reason, `Redirected to authentication page: ${endpoint}`);
  }
});

test('detectAuthStatus: catches redirection to third-party auth hosts (Google, Microsoft, Okta, Clerk) as status: "unauthenticated"', () => {
  const thirdPartyAuthUrls = [
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=123',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://auth0.com/authorize?client_id=abc',
    'https://okta.com/oauth2/default/v1/authorize',
    'https://clerk.myapp.com/sign-in',
  ];

  for (const authUrl of thirdPartyAuthUrls) {
    const result = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: authUrl,
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {},
    });
    assert.equal(result.status, 'unauthenticated', `Failed for 3rd party host: ${authUrl}`);
    assert.equal(result.reason, `Redirected to authentication page: ${authUrl}`);
  }
});

test('detectAuthStatus: does not flag target URL that is intentionally a login page', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/login'),
    finalUrl: 'https://example.com/login',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: {
        items: [{ inputs: [{ type: 'password', name: 'password' }] }],
      },
    },
    cookies: {},
  });
  // Since targetUrl already points to /login, finding password input does not trigger unauthenticated
  assert.notEqual(result.status, 'unauthenticated');
});

test('detectAuthStatus: catches password input on protected URL as status: "unauthenticated"', () => {
  // 1. Password input in probe.forms items
  const resFormPassword = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings'),
    finalUrl: 'https://example.com/settings',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: {
        items: [{ inputs: [{ type: 'password', name: 'user_password' }] }],
      },
    },
    cookies: {},
  });
  assert.equal(resFormPassword.status, 'unauthenticated');
  assert.equal(
    resFormPassword.reason,
    'Unauthenticated sign-in form with password input detected',
  );

  // 2. Input name matching /password/i in probe.forms
  const resFormNamedPass = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings'),
    finalUrl: 'https://example.com/settings',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: {
        items: [{ inputs: [{ type: 'text', name: 'account_password' }] }],
      },
    },
    cookies: {},
  });
  assert.equal(resFormNamedPass.status, 'unauthenticated');
  assert.equal(
    resFormNamedPass.reason,
    'Unauthenticated sign-in form with password input detected',
  );

  // 3. Password input in probe.interactive items
  const resInteractivePass = detectAuthStatus({
    targetUrl: new URL('https://example.com/profile'),
    finalUrl: 'https://example.com/profile',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: { items: [] },
      interactive: {
        items: [{ type: 'password', name: 'credential' }],
      },
    },
    cookies: {},
  });
  assert.equal(resInteractivePass.status, 'unauthenticated');
  assert.equal(
    resInteractivePass.reason,
    'Unauthenticated sign-in form with password input detected',
  );
});

test('detectAuthStatus: detects presence of auth tokens in localStorage as status: "authenticated"', () => {
  const tokenKeys = [
    'jwt',
    'access_token',
    'id_token',
    'auth_token',
    'session_id',
    'app_session',
  ];

  for (const key of tokenKeys) {
    const result = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key, value: 'token-xyz-123' }] },
          sessionStorage: { entries: [] },
        },
      },
      cookies: {},
    });
    assert.equal(result.status, 'authenticated', `Failed for localStorage key: ${key}`);
  }
});

test('detectAuthStatus: detects presence of auth tokens in sessionStorage as status: "authenticated"', () => {
  const tokenKeys = ['jwt', 'user_session', 'auth_token', 'access_token'];

  for (const key of tokenKeys) {
    const result = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [] },
          sessionStorage: { entries: [{ key, value: 'session-xyz' }] },
        },
      },
      cookies: {},
    });
    assert.equal(result.status, 'authenticated', `Failed for sessionStorage key: ${key}`);
  }
});

test('detectAuthStatus: detects presence of auth cookies as status: "authenticated"', () => {
  const cookieNames = ['session', 'auth_token', 'jwt', 'sid', 'logged_in'];

  for (const name of cookieNames) {
    const result = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {
        items: [{ name, value: 'cookie-value' }],
      },
    });
    assert.equal(result.status, 'authenticated', `Failed for cookie name: ${name}`);
  }
});

test('detectAuthStatus: returns status: "unknown" for standard content without auth indicators', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/articles/quick-start'),
    finalUrl: 'https://example.com/articles/quick-start',
    httpStatus: 200,
    networkEntries: [{ status: 200, resourceType: 'Document' }],
    probe: {
      forms: {
        items: [{ inputs: [{ type: 'text', name: 'q' }] }],
      },
      storage: {
        localStorage: { entries: [{ key: 'theme', value: 'dark' }] },
        sessionStorage: { entries: [{ key: 'sidebar_state', value: 'open' }] },
      },
    },
    cookies: {
      items: [{ name: '_analytics_id', value: 'anon_123' }],
    },
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, undefined);
});

// ---------------------------------------------------------------------------
// 4. clearManagedSession from src/cdp/browser.ts
// ---------------------------------------------------------------------------

test('clearManagedSession: clears profile directory when it exists and handles non-existent profile', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-auth-test-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) {
      process.env.AGENTSEYE_DATA_DIR = origDataDir;
    } else {
      delete process.env.AGENTSEYE_DATA_DIR;
    }
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  assert.ok(profileInfo.profileDirectory.startsWith(tempBase));

  // Case 1: When profile directory does not exist yet
  const resNonExistent = await clearManagedSession();
  assert.equal(resNonExistent.cleared, false);
  assert.equal(resNonExistent.profileId, profileInfo.profileId);
  assert.equal(resNonExistent.profileDirectory, profileInfo.profileDirectory);

  // Case 2: When profile directory exists with mock session data
  fs.mkdirSync(profileInfo.profileDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(profileInfo.profileDirectory, 'Cookies'),
    'dummy-sqlite-cookies-data',
  );
  fs.writeFileSync(
    path.join(profileInfo.profileDirectory, 'Preferences'),
    JSON.stringify({ profile: { name: 'Default' } }),
  );
  assert.equal(fs.existsSync(profileInfo.profileDirectory), true);

  const resExistent = await clearManagedSession();
  assert.equal(resExistent.cleared, true);
  assert.equal(resExistent.profileId, profileInfo.profileId);
  assert.equal(fs.existsSync(profileInfo.profileDirectory), false);
});

test('clearManagedSession: throws BROWSER_PROFILE_BUSY if inspection.lock is present', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-auth-lock-test-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) {
      process.env.AGENTSEYE_DATA_DIR = origDataDir;
    } else {
      delete process.env.AGENTSEYE_DATA_DIR;
    }
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const lockPath = path.join(
    tempBase,
    'profiles',
    profileInfo.profileId,
    'inspection.lock',
  );
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, String(process.pid));

  await assert.rejects(
    async () => {
      await clearManagedSession();
    },
    (err) => {
      assert.equal(err.name, 'InspectorError');
      assert.equal(err.code, 'BROWSER_PROFILE_BUSY');
      assert.match(err.message, /Cannot clear session: managed profile/);
      assert.match(err.message, /is currently in use/);
      return true;
    },
  );
});

test('CLI subprocess: standalone --clear-session executes successfully', (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-cli-clear-test-'));
  t.after(() => fs.rmSync(tempBase, { recursive: true, force: true }));

  // JSON output format (default)
  const resJson = spawnSync(process.execPath, [bundle, '--clear-session'], {
    env: { ...process.env, AGENTSEYE_DATA_DIR: tempBase },
    encoding: 'utf8',
  });
  assert.equal(resJson.status, 0, resJson.stderr);
  const parsed = JSON.parse(resJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message, 'Cleared session data');
  assert.equal(typeof parsed.profileId, 'string');
  assert.equal(parsed.cleared, false);

  // Plain text output format
  const resText = spawnSync(
    process.execPath,
    [bundle, '--clear-session', '--format', 'text'],
    {
      env: { ...process.env, AGENTSEYE_DATA_DIR: tempBase },
      encoding: 'utf8',
    },
  );
  assert.equal(resText.status, 0, resText.stderr);
  assert.match(resText.stdout, /\[agentsEye\] Cleared managed session for profile/);
});

// ---------------------------------------------------------------------------
// 5. Reporting integration
// ---------------------------------------------------------------------------

test('minimalSummary: includes auth object when present on report', () => {
  const mockReportUnauthenticated = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/portal',
      finalUrl: 'https://example.com/login',
    },
    run: { id: 'run-auth-1' },
    auth: {
      status: 'unauthenticated',
      reason: 'Redirected to authentication page: https://example.com/login',
    },
  };
  const summary1 = minimalSummary(mockReportUnauthenticated);
  assert.deepEqual(summary1.auth, {
    status: 'unauthenticated',
    reason: 'Redirected to authentication page: https://example.com/login',
  });

  const mockReportAuthenticated = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/dashboard',
      finalUrl: 'https://example.com/dashboard',
    },
    run: { id: 'run-auth-2' },
    auth: {
      status: 'authenticated',
    },
  };
  const summary2 = minimalSummary(mockReportAuthenticated);
  assert.deepEqual(summary2.auth, {
    status: 'authenticated',
  });

  const mockReportNoAuth = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/public',
      finalUrl: 'https://example.com/public',
    },
    run: { id: 'run-auth-3' },
  };
  const summary3 = minimalSummary(mockReportNoAuth);
  assert.equal(summary3.auth, undefined);
});

test('formatText: includes AUTH_REQUIRED line when auth.status === "unauthenticated"', () => {
  const reportWithReason = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/dashboard',
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 401,
    },
    run: { id: 'run-txt-1' },
    auth: {
      status: 'unauthenticated',
      reason: 'HTTP 401 Unauthorized',
    },
  };
  const textWithReason = formatText(reportWithReason);
  assert.match(textWithReason, /Auth:\s+AUTH_REQUIRED\s+-\s+HTTP 401 Unauthorized/);

  const reportDefaultReason = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/dashboard',
      finalUrl: 'https://example.com/dashboard',
    },
    run: { id: 'run-txt-2' },
    auth: {
      status: 'unauthenticated',
    },
  };
  const textDefaultReason = formatText(reportDefaultReason);
  assert.match(
    textDefaultReason,
    /Auth:\s+AUTH_REQUIRED\s+-\s+Authentication required/,
  );
});

test('formatText: includes "Auth: authenticated" line when auth.status === "authenticated"', () => {
  const reportAuthenticated = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/app',
      finalUrl: 'https://example.com/app',
      httpStatus: 200,
    },
    run: { id: 'run-txt-3' },
    auth: {
      status: 'authenticated',
    },
  };
  const text = formatText(reportAuthenticated);
  assert.match(text, /Auth:\s+authenticated/);
});

test('detectAuthStatus: handles real probe shapes (cookies.entries, flat forms.items, post-login 200)', () => {
  // Real collectCookies shape uses entries, not items
  const withCookieEntries = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/dashboard',
    httpStatus: 200,
    networkEntries: [],
    probe: {},
    cookies: { count: 1, entries: [{ name: 'session_id', httpOnly: true }] },
  });
  assert.equal(withCookieEntries.status, 'authenticated');

  // Real collectForms shape emits flat controls in forms.items
  const withFlatPassword = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/dashboard',
    httpStatus: 200,
    networkEntries: [],
    probe: { forms: { items: [{ tag: 'input', type: 'password', name: 'pwd', rendered: true }] } },
    cookies: { entries: [] },
  });
  assert.equal(withFlatPassword.status, 'unauthenticated');

  // Hidden (rendered: false) password control should not trigger false positive
  const withHiddenPassword = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/dashboard',
    httpStatus: 200,
    networkEntries: [],
    probe: { forms: { items: [{ tag: 'input', type: 'password', name: 'pwd', rendered: false }] } },
    cookies: { entries: [{ name: 'session_id' }] },
  });
  assert.equal(withHiddenPassword.status, 'authenticated');

  // Post-login 200 document supersedes an earlier pre-login 401 document
  const postLogin200 = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/dashboard',
    httpStatus: 200,
    networkEntries: [
      { resourceType: 'Document', status: 401 },
      { resourceType: 'Document', status: 200 },
    ],
    probe: {},
    cookies: { entries: [{ name: 'auth_token' }] },
  });
  assert.equal(postLogin200.status, 'authenticated');
});

test('formatText(minimalSummary): renders Auth line in default summary text output', () => {
  const summaryUnauth = minimalSummary({
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/dashboard',
      finalUrl: 'https://example.com/login',
      title: 'Sign In',
      httpStatus: 200,
    },
    run: { id: 'run-summary-txt-1' },
    auth: {
      status: 'unauthenticated',
      reason: 'Redirected to authentication page: https://example.com/login',
    },
  });
  const textUnauth = formatText(summaryUnauth);
  assert.match(textUnauth, /Auth:\s+AUTH_REQUIRED\s+-\s+Redirected to authentication page/);
});
