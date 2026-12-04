import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  detectAuthStatus,
  clearManagedSession,
  findBrowser,
  getManagedProfileInfo,
  attachToCdp,
  inspectPage,
  minimalSummary,
  focusReport,
  selectSections,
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
  assert.equal(parsed.explicitHeaded, false);
  assert.equal(parsed.url, 'https://example.com');

  const explicit = parseArgs(['https://example.com', '--managed', '--headed']);
  assert.equal(explicit.headed, true);
  assert.equal(explicit.explicitHeaded, true);
});

test('parseArgs: --interactive-login alias sets login: true, implies managed: true and headed: true', () => {
  const parsed = parseArgs(['https://example.com', '--interactive-login']);
  assert.equal(parsed.login, true);
  assert.equal(parsed.managed, true);
  assert.equal(parsed.headed, true);
  assert.equal(parsed.url, 'https://example.com');
});

test('parseArgs: --login keeps default timeoutMs at 30,000ms and sets loginTimeoutMs to 120,000ms', () => {
  const parsedLogin = parseArgs(['https://example.com', '--login']);
  assert.equal(parsedLogin.timeoutMs, 30000);
  assert.equal(parsedLogin.loginTimeoutMs, 120000);
  assert.equal(parsedLogin.explicitTimeout, false);

  const parsedInteractive = parseArgs(['https://example.com', '--interactive-login']);
  assert.equal(parsedInteractive.timeoutMs, 30000);
  assert.equal(parsedInteractive.loginTimeoutMs, 120000);
  assert.equal(parsedInteractive.explicitTimeout, false);
});

test('parseArgs: --login applies explicit --timeout to both timeoutMs and loginTimeoutMs', () => {
  const parsedAfter = parseArgs(['https://example.com', '--login', '--timeout', '45000']);
  assert.equal(parsedAfter.timeoutMs, 45000);
  assert.equal(parsedAfter.loginTimeoutMs, 45000);
  assert.equal(parsedAfter.explicitTimeout, true);

  const parsedBefore = parseArgs(['https://example.com', '--timeout', '45000', '--login']);
  assert.equal(parsedBefore.timeoutMs, 45000);
  assert.equal(parsedBefore.loginTimeoutMs, 45000);
  assert.equal(parsedBefore.explicitTimeout, true);

  const parsedInteractive = parseArgs([
    'https://example.com',
    '--interactive-login',
    '--timeout',
    '45000',
  ]);
  assert.equal(parsedInteractive.timeoutMs, 45000);
  assert.equal(parsedInteractive.loginTimeoutMs, 45000);
  assert.equal(parsedInteractive.explicitTimeout, true);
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

test('parseArgs: --clear-session with target URL sets clearSession: true, managed: true, and url', () => {
  const parsed = parseArgs(['https://example.com', '--clear-session']);
  assert.equal(parsed.clearSession, true);
  assert.equal(parsed.managed, true);
  assert.equal(parsed.url, 'https://example.com');
});

test('parseArgs: standalone --clear-session without URL sets managed: true, url: null, and does not throw', () => {
  const parsed = parseArgs(['--clear-session']);
  assert.equal(parsed.clearSession, true);
  assert.equal(parsed.managed, true);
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

test('detectAuthStatus: flags same-origin Fetch/XHR 401/403 as unauthenticated and ignores cross-origin', () => {
  for (const [resourceType, status] of [
    ['Fetch', 401],
    ['XHR', 403],
  ]) {
    const res = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [{ resourceType, status, url: 'https://example.com/api/me' }],
      probe: {},
      cookies: { entries: [{ name: 'session_id', value: 'expired' }] },
    });
    assert.equal(res.status, 'unauthenticated', `Expected unauthenticated for ${resourceType} ${status}`);
    assert.equal(res.reason, 'Same-origin API request returned HTTP 401/403');
  }

  const crossOrigin = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/dashboard',
    httpStatus: 200,
    networkEntries: [
      { resourceType: 'Fetch', status: 401, url: 'https://telemetry.other.example/collect' },
      { resourceType: 'XHR', status: 403, url: 'https://api.thirdparty.example/check' },
    ],
    probe: {},
    cookies: {},
  });
  assert.equal(crossOrigin.status, 'unknown');
});

test('detectAuthStatus: ignores autocomplete="new-password" inputs in forms and interactive items', () => {
  const inForms = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings/password'),
    finalUrl: 'https://example.com/settings/password',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: {
        items: [
          {
            tag: 'input',
            type: 'password',
            name: 'new_password',
            autocomplete: 'new-password',
            rendered: true,
          },
        ],
      },
    },
    cookies: { entries: [{ name: 'session_id', httpOnly: true }] },
  });
  assert.equal(inForms.status, 'authenticated');

  const inInteractive = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings/password'),
    finalUrl: 'https://example.com/settings/password',
    httpStatus: 200,
    networkEntries: [],
    probe: {
      forms: { items: [] },
      interactive: {
        items: [
          {
            tag: 'input',
            type: 'password',
            name: 'password',
            autocomplete: 'new-password',
            rendered: true,
          },
        ],
      },
    },
    cookies: {},
  });
  assert.equal(inInteractive.status, 'unknown');
});

test('detectAuthStatus: does not flag logged-in settings/profile page with rich app landmarks and password input', () => {
  const richSettingsProbe = {
    landmarks: {
      main: { count: 1 },
      navigation: { count: 1 },
      complementary: { count: 1 },
    },
    forms: {
      items: [{ tag: 'input', type: 'password', name: 'current_password', rendered: true }],
    },
    interactive: {
      count: 6,
      items: [
        { tag: 'a', name: 'Overview' },
        { tag: 'a', name: 'Security' },
        { tag: 'a', name: 'Billing' },
        { tag: 'button', name: 'Save changes' },
        { tag: 'button', name: 'Sign out' },
        { tag: 'input', type: 'password', name: 'current_password', rendered: true },
      ],
    },
  };

  const withCookie = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings/security'),
    finalUrl: 'https://example.com/settings/security',
    httpStatus: 200,
    networkEntries: [],
    probe: richSettingsProbe,
    cookies: { entries: [{ name: 'session_id', httpOnly: true }] },
  });
  assert.equal(withCookie.status, 'authenticated');

  const withoutCookie = detectAuthStatus({
    targetUrl: new URL('https://example.com/settings/security'),
    finalUrl: 'https://example.com/settings/security',
    httpStatus: 200,
    networkEntries: [],
    probe: richSettingsProbe,
    cookies: { entries: [] },
  });
  assert.equal(withoutCookie.status, 'unknown');
});

test('detectAuthStatus: ignores guest/CSRF cookies and CSRF storage keys', () => {
  for (const name of ['csrf_token', 'xsrf-token', 'oauth_state', 'auth_nonce']) {
    const cookieRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: { entries: [{ name, value: 'v' }] },
    });
    assert.equal(cookieRes.status, 'unknown', `Unexpected authenticated for cookie ${name}`);

    const storageRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key: name, value: 'v' }] },
          sessionStorage: { entries: [{ key: name, value: 'v' }] },
        },
      },
      cookies: {},
    });
    assert.equal(storageRes.status, 'unknown', `Unexpected authenticated for storage key ${name}`);
  }
});

test('detectAuthStatus: does not mark redirect from protected path to root / as authenticated', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard'),
    finalUrl: 'https://example.com/',
    httpStatus: 200,
    networkEntries: [],
    probe: {},
    cookies: { entries: [{ name: 'session_id', value: 'guest-or-stale' }] },
  });
  assert.equal(result.status, 'unknown');
});

test('detectAuthStatus: recognizes prefixed and namespaced session/token keys across frameworks', () => {
  const positiveKeys = [
    'token',
    'laravel_session',
    'sb-projref123-auth-token',
    'sb-projref123-auth-token.0',
    'firebase:authUser:AIzaSyExampleKey:default',
    'CognitoIdentityServiceProvider.3abc4def.alice.accessToken',
    'CognitoIdentityServiceProvider.3abc4def.alice.idToken',
    'CognitoIdentityServiceProvider.3abc4def.alice.refreshToken',
    'CognitoIdentityServiceProvider.3abc4def.user@example.com.accessToken',
    'estate_session',
    'golang_session',
    'prefix_token',
    'republic_session',
    'better-auth.session_token',
    '__Secure-better-auth.session_token',
    '__Secure-next-auth.session-token',
    '__Host-authjs.session-token',
  ];

  for (const key of positiveKeys) {
    const cookieRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: { entries: [{ name: key, value: 'opaque-token-value-1234' }] },
    });
    assert.equal(cookieRes.status, 'authenticated', `Expected authenticated for cookie: ${key}`);

    const storageRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key, value: 'opaque-token-value-1234' }] },
          sessionStorage: { entries: [] },
        },
      },
      cookies: {},
    });
    assert.equal(storageRes.status, 'authenticated', `Expected authenticated for storage key: ${key}`);
  }
});

test('detectAuthStatus: rejects non-auth analytics, telemetry, PKCE, cart, and captcha tokens', () => {
  const negativeKeys = [
    '_ga_session',
    '_ga_session_G123ABC',
    'hjSession',
    'hjSessionUser_987654',
    'intercom-session-xyz',
    'amplitude_session',
    'cart_token',
    'device_token',
    'push_token',
    'fcm_token',
    'recaptcha_token',
    'turnstile_token',
    'captcha_token',
    'preview_token',
    'code_verifier',
    'sb-projref123-auth-token-code-verifier',
    'session_timeout',
    'token_type',
    'access_token_expires_at',
    'oauth_state',
    'user.lang_token',
    'public_token',
    'pref_token',
  ];

  for (const key of negativeKeys) {
    const cookieRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/'),
      finalUrl: 'https://example.com/',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: { entries: [{ name: key, value: 'non-auth-value-123456' }] },
    });
    assert.equal(cookieRes.status, 'unknown', `Unexpected authenticated for cookie: ${key}`);

    const storageRes = detectAuthStatus({
      targetUrl: new URL('https://example.com/'),
      finalUrl: 'https://example.com/',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key, value: 'non-auth-value-123456' }] },
          sessionStorage: { entries: [] },
        },
      },
      cookies: {},
    });
    assert.equal(storageRes.status, 'unknown', `Unexpected authenticated for storage key: ${key}`);
  }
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
  const lockPath = path.join(tempBase, 'profiles', profileInfo.profileId, 'inspection.lock');
  assert.ok(profileInfo.profileDirectory.startsWith(tempBase));

  // Case 1: When profile directory does not exist yet
  const resNonExistent = await clearManagedSession();
  assert.equal(resNonExistent.cleared, false);
  assert.equal(resNonExistent.profileId, profileInfo.profileId);
  assert.equal(resNonExistent.profileDirectory, profileInfo.profileDirectory);
  assert.equal(fs.existsSync(lockPath), false);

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
  assert.equal(fs.existsSync(lockPath), false);
});

test('clearManagedSession: gracefully closes active managed browser endpoint before deleting profile', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-auth-active-test-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (origDataDir !== undefined) {
      process.env.AGENTSEYE_DATA_DIR = origDataDir;
    } else {
      delete process.env.AGENTSEYE_DATA_DIR;
    }
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const lockPath = path.join(tempBase, 'profiles', profileInfo.profileId, 'inspection.lock');
  fs.mkdirSync(profileInfo.profileDirectory, { recursive: true });
  fs.writeFileSync(path.join(profileInfo.profileDirectory, 'Cookies'), 'active-session');
  fs.writeFileSync(
    path.join(profileInfo.profileDirectory, 'DevToolsActivePort'),
    `${port}\n/devtools/browser/managed-test\n`,
  );

  let connectedEndpoint = null;
  const sentMethods = [];
  let cdpClosed = false;

  const res = await clearManagedSession({
    connect: async (endpoint) => {
      connectedEndpoint = endpoint;
      return {
        send: async (method) => {
          sentMethods.push(method);
          if (method === 'Browser.close') {
            await new Promise((resolve) => server.close(resolve));
          }
          return {};
        },
        close: () => {
          cdpClosed = true;
        },
      };
    },
  });

  assert.equal(connectedEndpoint, `ws://127.0.0.1:${port}/devtools/browser/managed-test`);
  assert.deepEqual(sentMethods, ['Browser.close']);
  assert.equal(cdpClosed, true);
  assert.equal(server.listening, false);
  assert.equal(res.cleared, true);
  assert.equal(res.profileId, profileInfo.profileId);
  assert.equal(fs.existsSync(profileInfo.profileDirectory), false);
  assert.equal(fs.existsSync(lockPath), false);
});

test('attachToCdp: defaults Target.createTarget to background: true and honors background: false', async () => {
  const runAttach = async (extraOpts = {}) => {
    let createTargetParams = null;
    const attached = await attachToCdp('http://127.0.0.1:9222', {
      ...extraOpts,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      getJson: async () => ({
        Browser: 'Chrome/130',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test-id',
      }),
      connect: async () => ({
        send: async (method, params) => {
          if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-1' };
          if (method === 'Target.createTarget') {
            createTargetParams = params;
            return { targetId: 'tgt-1' };
          }
          if (method === 'Target.attachToTarget') return { sessionId: 'sess-1' };
          if (method === 'Target.closeTarget') return { success: true };
          return {};
        },
        on: () => () => {},
        close: () => {},
        socket: {},
      }),
    });
    await attached.cleanup();
    return createTargetParams;
  };

  const defaultParams = await runAttach();
  assert.equal(defaultParams.background, true);

  const foregroundParams = await runAttach({ background: false });
  assert.equal(foregroundParams.background, false);
});

test('attachToCdp: separates connectTimeoutMs from commandTimeoutMs for session commands', async () => {
  let seenGetJsonTimeout;
  let seenConnectOptions;
  const attached = await attachToCdp('http://127.0.0.1:9222', {
    timeoutMs: 1_500,
    commandTimeoutMs: 90_000,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    getJson: async (_url, opts) => {
      seenGetJsonTimeout = opts.timeoutMs;
      return {
        Browser: 'Chrome/130',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test-id',
      };
    },
    connect: async (_wsUrl, opts) => {
      seenConnectOptions = opts;
      return {
        send: async (method) => {
          if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-1' };
          if (method === 'Target.createTarget') return { targetId: 'tgt-1' };
          if (method === 'Target.attachToTarget') return { sessionId: 'sess-1' };
          if (method === 'Target.closeTarget') return { success: true };
          return {};
        },
        on: () => () => {},
        close: () => {},
        socket: {},
      };
    },
  });
  await attached.cleanup();
  assert.equal(seenGetJsonTimeout, 1_500);
  assert.equal(seenConnectOptions.connectTimeoutMs, 1_500);
  assert.equal(seenConnectOptions.commandTimeoutMs, 90_000);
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

test('focusReport, selectSections, and formatText preserve report.auth', () => {
  const unauthReport = {
    ok: true,
    schemaVersion: '1.0',
    target: {
      requestedUrl: 'https://example.com/dashboard',
      finalUrl: 'https://example.com/login',
    },
    run: { id: 'run-focus-auth-1' },
    auth: {
      status: 'unauthenticated',
      reason: 'Redirected to authentication page: https://example.com/login',
    },
    issues: [],
    network: { summary: { total: 1, failed: 0 }, requests: [] },
    forms: { items: [] },
    interactive: { items: [] },
    dom: { stats: { elementNodes: 10 }, tree: { tag: 'body' } },
  };

  for (const slice of ['issues', 'network', 'forms', 'interactive']) {
    const focused = focusReport(unauthReport, slice);
    assert.deepEqual(focused.auth, unauthReport.auth, `Missing auth on ${slice} slice`);
  }

  const { auth: _omitted, ...reportWithoutAuth } = unauthReport;
  const focusedNoAuth = focusReport(reportWithoutAuth, 'issues');
  assert.equal('auth' in focusedNoAuth, false);

  const included = selectSections(unauthReport, { include: ['dom'] });
  assert.deepEqual(included.auth, unauthReport.auth);
  assert.ok(included.dom);
  assert.equal(included.network, undefined);

  const excluded = selectSections(unauthReport, { exclude: ['auth'] });
  assert.deepEqual(excluded.auth, unauthReport.auth);

  const focusText = formatText(focusReport(unauthReport, 'issues'));
  assert.match(
    focusText,
    /Auth:\s+AUTH_REQUIRED\s+-\s+Redirected to authentication page: https:\/\/example\.com\/login/,
  );
});

test('C10: --login cookie polling queries full URLs so subpath-scoped cookies are detected', async () => {
  const listeners = new Map();
  const cookieQueries = [];
  let cookiePolls = 0;

  const fakeCdp = {
    on: (event, handler) => {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    send: async (method, params) => {
      if (method === 'Page.navigate' || method === 'Page.reload') {
        queueMicrotask(() => {
          for (const fn of listeners.get('Page.loadEventFired') ?? []) fn({});
        });
        return { frameId: 'main-frame' };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame', url: 'http://127.0.0.1/app/dashboard' } } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        if (expr === 'location.href') return { result: { value: 'http://127.0.0.1/app/login' } };
        if (expr.includes('sessionStorage')) return { result: { value: [] } };
        if (expr.includes('input[type="password"]')) return { result: { value: false } };
        return {
          result: {
            value: {
              page: { url: 'http://127.0.0.1/app/dashboard', title: 'App', metrics: {} },
              dom: { stats: { nodes: 1, elementNodes: 1 }, tree: { tag: 'body' } },
              interactive: { items: [] },
              forms: { items: [] },
              issues: [],
              warnings: [],
              headings: { items: [] },
              landmarks: {},
            },
          },
        };
      }
      if (method === 'Network.getCookies') {
        const urls = params?.urls ?? [];
        cookieQueries.push(urls);
        const hasSubpathUrl = urls.some((u) => {
          try {
            return new URL(u).pathname.startsWith('/app');
          } catch {
            return false;
          }
        });
        cookiePolls += 1;
        // Return the subpath-scoped cookie only when queried with the full /app/... URL.
        if (cookiePolls >= 2 && hasSubpathUrl) {
          return { cookies: [{ name: 'app_session', value: 'tok-123' }] };
        }
        return { cookies: [] };
      }
      return {};
    },
  };

  const report = await inspectPage(
    fakeCdp,
    {
      url: 'http://127.0.0.1/app/dashboard',
      login: true,
      loginTimeoutMs: 5_000,
      timeoutMs: 5_000,
      idleMs: 10,
      waitMs: 0,
      headers: [],
      viewport: { width: 375, height: 667, dpr: 1, mobile: true },
      sanitizeInjections: 'neutralize',
      redact: 'sensitive',
    },
    { sharedProfile: true, browserMode: 'managed' },
  );

  assert.equal(report.ok, true);
  // At least baseline + polling + final collectCookies queries ran, none using bare origin without path.
  assert.ok(cookieQueries.length >= 3, `Expected >= 3 cookie queries, got ${cookieQueries.length}`);
  assert.ok(
    cookieQueries[0].includes('http://127.0.0.1/app/login') &&
      cookieQueries[0].includes('http://127.0.0.1/app/dashboard'),
    `Baseline query missing full URLs: ${JSON.stringify(cookieQueries[0])}`,
  );
  assert.ok(
    !report.warnings.some((w) => /Interactive login timed out/i.test(w)),
    `Unexpected login timeout warning: ${JSON.stringify(report.warnings)}`,
  );
});


test('F-R2: waitForInteractiveLogin excludes cross-origin SSO URLs from baselineCookies and separates same-name cookies by domain/path', async () => {
  const listeners = new Map();
  const cookieQueries = [];
  let cookiePolls = 0;

  const fakeCdp = {
    on: (event, handler) => {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    send: async (method, params) => {
      if (method === 'Page.navigate' || method === 'Page.reload') {
        queueMicrotask(() => {
          for (const fn of listeners.get('Page.loadEventFired') ?? []) fn({});
        });
        return { frameId: 'main-frame' };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame', url: 'https://sso.example.org/auth' } } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        if (expr === 'location.href') {
          return {
            result: {
              value: cookiePolls === 0 ? 'https://sso.example.org/auth' : 'http://127.0.0.1/app/login',
            },
          };
        }
        if (expr.includes('sessionStorage')) return { result: { value: [] } };
        if (expr.includes('input[type="password"]')) return { result: { value: false } };
        return {
          result: {
            value: {
              page: { url: 'http://127.0.0.1/app/dashboard', title: 'App', metrics: {} },
              dom: { stats: { nodes: 1, elementNodes: 1 }, tree: { tag: 'body' } },
              interactive: { items: [] },
              forms: { items: [] },
              issues: [],
              warnings: [],
              headings: { items: [] },
              landmarks: {},
            },
          },
        };
      }
      if (method === 'Network.getCookies') {
        cookieQueries.push(params?.urls ?? []);
        cookiePolls += 1;
        if (cookiePolls === 1) {
          // Stale root cookie shares the same name as the future /app session cookie.
          return {
            cookies: [{ name: 'session', domain: '127.0.0.1', path: '/', value: 'root-anon' }],
          };
        }
        // Order root cookie second to prove earlier path cookies do not overwrite each other.
        return {
          cookies: [
            { name: 'session', domain: '127.0.0.1', path: '/app', value: 'app-authenticated' },
            { name: 'session', domain: '127.0.0.1', path: '/', value: 'root-anon' },
          ],
        };
      }
      return {};
    },
  };

  const report = await inspectPage(
    fakeCdp,
    {
      url: 'http://127.0.0.1/app/dashboard',
      login: true,
      loginTimeoutMs: 5_000,
      timeoutMs: 5_000,
      idleMs: 10,
      waitMs: 0,
      headers: [],
      viewport: { width: 375, height: 667, dpr: 1, mobile: true },
      sanitizeInjections: 'neutralize',
      redact: 'sensitive',
    },
    { sharedProfile: true, browserMode: 'managed' },
  );

  assert.equal(report.ok, true);
  assert.deepEqual(cookieQueries[0], ['http://127.0.0.1/app/dashboard']);
  assert.ok(
    !cookieQueries[0].some((u) => u.includes('sso.example.org')),
    `Cross-origin login URL leaked into baseline cookie query: ${JSON.stringify(cookieQueries[0])}`,
  );
  assert.ok(
    !report.warnings.some((w) => /Interactive login timed out/i.test(w)),
    `Expected /app cookie update to resolve login without collision: ${JSON.stringify(report.warnings)}`,
  );
});

test('H2: --login flushes persistent cookies via graceful close and --managed --headed detaches across parent exit', async (t) => {
  let browserPath = null;
  try {
    browserPath = findBrowser(null);
  } catch {
    browserPath = null;
  }
  if (!browserPath) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    t.skip('SKIPPED: Headed Chromium tests require DISPLAY or WAYLAND_DISPLAY on Linux');
    return;
  }
  if (process.platform === 'win32' && (process.env.CI || process.env.GITHUB_ACTIONS)) {
    t.skip('SKIPPED: Headed Chromium tests require an interactive desktop session on Windows CI');
    return;
  }

  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-h2-login-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  const server = http.createServer((req, res) => {
    const cookies = String(req.headers.cookie || '');
    const hasAuthCookie = cookies.includes('token=persist-secret-xyz123');
    if (req.url === '/do-login') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'token=persist-secret-xyz123; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax',
      });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><title>Login</title></head><body>
        <h1>Sign in</h1>
        <form><input type="password" name="password" /></form>
        <script>
          setTimeout(() => {
            fetch('/do-login', { credentials: 'include' }).then(() => {
              location.href = '/dashboard';
            });
          }, 2500);
        </script>
      </body></html>`);
      return;
    }
    if (req.url === '/dashboard') {
      if (!hasAuthCookie) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><title>Dashboard</title></head><body>
        <main><h1>Authenticated Dashboard</h1><button type="button">Account</button></main>
      </body></html>`);
      return;
    }
    res.writeHead(204);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dashboardUrl = `http://127.0.0.1:${port}/dashboard`;

  t.after(async () => {
    await clearManagedSession().catch(() => {});
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const env = { ...process.env, AGENTSEYE_DATA_DIR: tempBase };
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bundle, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

  // 1. --login completes login, inspects dashboard, and closes Chrome cleanly so cookies flush to disk.
  const loginRes = await runCli([dashboardUrl, '--login', '--timeout', '20000']);
  assert.equal(loginRes.code, 0, `Login run failed: ${loginRes.stderr}`);
  const loginReport = JSON.parse(loginRes.stdout);
  assert.equal(loginReport.auth?.status, 'authenticated');

  const profileInfo = getManagedProfileInfo();
  const devToolsFile = path.join(profileInfo.profileDirectory, 'DevToolsActivePort');
  assert.equal(
    fs.existsSync(devToolsFile),
    false,
    'Newly launched --login browser should be closed cleanly after flushing session',
  );

  // 2. Subsequent headless --managed run (fresh Chrome launch from disk) must still be authenticated.
  const nextRes = await runCli([dashboardUrl, '--managed', '--quiet']);
  assert.equal(nextRes.code, 0, `Subsequent managed run failed: ${nextRes.stderr}`);
  const nextReport = JSON.parse(nextRes.stdout);
  assert.equal(nextReport.auth?.status, 'authenticated');
  assert.ok(nextReport.target?.finalUrl?.endsWith('/dashboard'));
  assert.equal(nextReport.headings?.items?.[0]?.text, 'Authenticated Dashboard');

  // 3. Explicit --managed --headed detaches and leaves the browser running after parent exits;
  // clearManagedSession cleanly closes it before cleanup.
  const headedRes = await runCli([dashboardUrl, '--managed', '--headed', '--quiet']);
  assert.equal(headedRes.code, 0, `Headed managed run failed: ${headedRes.stderr}`);
  assert.equal(
    fs.existsSync(devToolsFile),
    true,
    'Detached --managed --headed browser should survive parent CLI exit',
  );
  const cleared = await clearManagedSession();
  assert.equal(cleared.cleared, true);
});

test('H6: session diagnostics record profile/cookie metadata without values or unrelated origins and stay opt-in in minimalSummary', async () => {
  const listeners = new Map();
  const fakeCdp = {
    on: (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(fn);
      return () => listeners.get(method)?.delete(fn);
    },
    send: async (method, params) => {
      if (method === 'Page.navigate') {
        queueMicrotask(() => {
          for (const fn of listeners.get('Page.loadEventFired') ?? []) fn({});
        });
        return { frameId: 'main-frame' };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame', url: 'http://127.0.0.1/dashboard' } } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        if (expr === 'location.href') return { result: { value: 'http://127.0.0.1/dashboard' } };
        return {
          result: {
            value: {
              page: { url: 'http://127.0.0.1/dashboard', title: 'Dash', metrics: {} },
              dom: { stats: { nodes: 1, elementNodes: 1 }, tree: { tag: 'body' } },
              interactive: { items: [] },
              forms: { items: [] },
              issues: [],
              warnings: [],
              headings: { items: [] },
              landmarks: {},
            },
          },
        };
      }
      if (method === 'Network.getCookies') {
        throw new Error('Network.getCookies unavailable in test fallback');
      }
      if (method === 'Storage.getCookies') {
        return {
          cookies: [
            {
              name: 'better-auth.session_token',
              value: 'TOP-SECRET-SESSION-VALUE',
              domain: '127.0.0.1',
              path: '/',
              expires: 1893456000,
              session: false,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
            {
              name: 'other_site_sid',
              value: 'MUST-NOT-LEAK',
              domain: 'evil.example.org',
              path: '/',
              session: true,
              httpOnly: true,
              secure: true,
            },
          ],
        };
      }
      return {};
    },
  };

  const parsed = parseArgs(['http://127.0.0.1/dashboard', '--managed', '--wait-ms', '0', '--no-network-idle']);
  const report = await inspectPage(fakeCdp, parsed, {
    browserMode: 'managed',
    profileId: 'managed-chrome-abc123',
    profileDirectory: '/tmp/managed-profile/browser',
    reused: false,
    devToolsEndpointPresent: false,
    lockState: 'acquired',
  });

  assert.equal(report.session?.profileId, 'managed-chrome-abc123');
  assert.equal(report.session?.browserMode, 'managed');
  assert.equal(report.session?.lifecycle, 'launched');
  assert.equal(report.session?.devToolsEndpointPresent, false);
  assert.equal(report.session?.lockState, 'acquired');
  assert.equal(report.session?.targetOrigin, 'http://127.0.0.1');
  assert.equal(report.session?.cookies?.count, 1);
  assert.equal(report.session?.cookies?.entries[0]?.name, 'better-auth.session_token');
  assert.equal(Object.hasOwn(report.session?.cookies?.entries[0] ?? {}, 'value'), false);
  assert.equal(JSON.stringify(report.session).includes('TOP-SECRET-SESSION-VALUE'), false);
  assert.equal(JSON.stringify(report.session).includes('evil.example.org'), false);

  // Omitted from minimalSummary by default
  const defaultSummary = minimalSummary(report);
  assert.equal(defaultSummary.session, undefined);

  // Included when --session-diagnostics is passed
  const diagParsed = parseArgs(['http://127.0.0.1/dashboard', '--session-diagnostics']);
  assert.equal(diagParsed.sessionDiagnostics, true);
  const diagSummary = minimalSummary(report, diagParsed);
  assert.equal(diagSummary.session?.profileId, 'managed-chrome-abc123');
  assert.equal(diagSummary.session?.cookieCount, 1);

  // Focus slice & show query support
  const focused = focusReport(report, 'session');
  assert.equal(focused.session?.profileId, 'managed-chrome-abc123');
  const txt = formatText(focused);
  assert.match(txt, /Session: mode=managed lifecycle=launched/);

  // 0 cookies from collectCookies must not trigger duplicate Network.getCookies call
  let networkGetCookiesCalls = 0;
  const zeroCookieCdp = {
    on: fakeCdp.on,
    send: async (method, params) => {
      if (method === 'Network.getCookies') {
        networkGetCookiesCalls += 1;
        return { cookies: [] };
      }
      if (method === 'Storage.getCookies') {
        throw new Error('Storage.getCookies should not be called when Network.getCookies succeeds');
      }
      return fakeCdp.send(method, params);
    },
  };
  const zeroReport = await inspectPage(zeroCookieCdp, parsed, {
    browserMode: 'managed',
    profileId: 'managed-chrome-abc123',
    profileDirectory: '/tmp/managed-profile/browser',
    reused: false,
    devToolsEndpointPresent: false,
    lockState: 'acquired',
  });
  assert.equal(networkGetCookiesCalls, 1);
  assert.equal(zeroReport.session?.cookies?.count, 0);
});
