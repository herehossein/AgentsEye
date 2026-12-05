import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  computeNavigationDivergence,
  detectAuthStatus,
  evaluateAssertions,
  findBrowser,
  focusReport,
  formatText,
  minimalSummary,
  parseArgs,
  parseStorageStatePayload,
} from '../../dist/agentsEye.mjs';

const SCRIPT_PATH = path.resolve('dist/agentsEye.mjs');

function hasBrowser() {
  try {
    return Boolean(findBrowser(null));
  } catch {
    return false;
  }
}

function runCli(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
      cwd,
      env: {
        ...process.env,
        AGENTSEYE_DATA_DIR: path.join(cwd, 'data'),
        TEMP: cwd,
        TMP: cwd,
        TMPDIR: cwd,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

// ============================================================================
// I1: Navigation Divergence & Client-Side Auth Redirect Detection
// ============================================================================
test('I1: computeNavigationDivergence normalizes trailing slashes and detects path/origin mismatch', () => {
  assert.equal(
    computeNavigationDivergence(
      new URL('https://example.com'),
      new URL('https://example.com/'),
    ),
    false,
  );
  assert.equal(
    computeNavigationDivergence(
      new URL('https://example.com/app'),
      new URL('https://example.com/app/'),
    ),
    false,
  );
  assert.equal(
    computeNavigationDivergence(
      new URL('https://example.com/dashboard/offers/123'),
      new URL('https://example.com/'),
    ),
    true,
  );
  assert.equal(
    computeNavigationDivergence(
      new URL('https://example.com/dashboard'),
      new URL('https://auth.example.com/dashboard'),
    ),
    true,
  );
});

test('I1: detectAuthStatus flags unauthenticated client-side redirect from protected SPA path to root', () => {
  const result = detectAuthStatus({
    targetUrl: new URL('https://example.com/dashboard/offers/123'),
    finalUrl: 'https://example.com/',
    httpStatus: 200,
    networkEntries: [],
    probe: {},
    cookies: { entries: [] },
  });
  assert.equal(result.status, 'unauthenticated');
  assert.match(result.reason, /Client-side redirect from protected path/);

  // Non-protected path redirecting to root without auth indicators stays unknown
  const nonProtected = detectAuthStatus({
    targetUrl: new URL('https://example.com/promo-banner'),
    finalUrl: 'https://example.com/',
    httpStatus: 200,
    networkEntries: [],
    probe: {},
    cookies: { entries: [] },
  });
  assert.equal(nonProtected.status, 'unknown');
});

test('I1: minimalSummary, focusReport, and formatText surface navigationDiverged', () => {
  const report = {
    ok: true,
    schemaVersion: '1.0',
    navigationDiverged: true,
    target: {
      requestedUrl: 'https://example.com/dashboard/offers',
      finalUrl: 'https://example.com/',
      navigationDiverged: true,
      httpStatus: 200,
    },
    auth: { status: 'unauthenticated', reason: 'Client-side redirect' },
    warnings: ['Navigation diverged from requested URL: https://example.com/dashboard/offers -> https://example.com/'],
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    console: { counts: {}, entries: [] },
    dialogs: [],
  };
  const summary = minimalSummary(report);
  assert.equal(summary.navigationDiverged, true);
  assert.equal(summary.target.navigationDiverged, true);
  assert.match(formatText(summary), /Navigation: DIVERGED/);

  const focused = focusReport(report, 'issues');
  assert.equal(focused.navigationDiverged, true);
  assert.match(formatText(focused), /Navigation: DIVERGED/);
});

test('I1: loopback SPA client-side redirect (/dashboard/offers/1 -> /) sets navigationDiverged and AUTH_REQUIRED', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i1-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>SPA App</title></head>
<body>
  <main id="app"><h1>Home Landing</h1></main>
  <script>
    if (location.pathname.startsWith('/dashboard') && !localStorage.getItem('token')) {
      history.replaceState(null, '', '/');
    }
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const { status, stdout, stderr } = await runCli(
      [`http://127.0.0.1:${port}/dashboard/offers/1`, '--private', '--timeout', '20000'],
      testCwd,
    );
    assert.equal(status, 0, `CLI exited ${status}: ${stderr}`);
    const out = JSON.parse(stdout);
    assert.equal(out.navigationDiverged, true);
    assert.equal(out.target.navigationDiverged, true);
    assert.equal(out.auth?.status, 'unauthenticated');
    assert.ok(out.issues.some((i) => i.code === 'AUTH_REQUIRED'));
    assert.ok(out.warnings.some((w) => /Navigation diverged/i.test(w)));
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I2: Truthful Signals (Errors, Network Failures, Skipped Actions)
// ============================================================================
test('I2: minimalSummary and focusReport("issues") surface signals, networkFailures, and skippedActions', () => {
  const report = {
    ok: true,
    schemaVersion: '1.0',
    navigationDiverged: false,
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/', httpStatus: 200 },
    issues: [],
    errors: {
      uncaught: [{ text: 'Hydration failed because the initial UI did not match' }],
      logErrors: [],
    },
    console: { counts: { error: 1 }, entries: [] },
    network: {
      summary: { total: 4, failed: 1 },
      failures: [{ method: 'GET', url: 'https://example.com/api/me', status: 403, errorText: 'HTTP 403' }],
    },
    interactions: {
      actions: [
        {
          type: 'click',
          value: '@e1',
          status: 'skipped',
          reason: 'Potentially destructive action blocked by text safety policy',
          target: { tag: 'button', name: 'Delete Account' },
        },
      ],
      exploration: { performed: 0, skipped: [] },
    },
    dialogs: [],
    warnings: [],
  };

  const summary = minimalSummary(report);
  assert.deepEqual(summary.signals, {
    issues: 0,
    uncaughtErrors: 1,
    networkFailures: 1,
    skippedActions: 1,
    navigationDiverged: false,
  });
  assert.equal(summary.interactions.skippedActions.length, 1);
  assert.equal(summary.interactions.skippedActions[0].status, 'skipped');
  assert.match(summary.interactions.skippedActions[0].reason, /destructive/i);

  const summaryText = formatText(summary);
  assert.match(summaryText, /Signals: issues=0 uncaughtErrors=1 networkFailures=1 skippedActions=1/);
  assert.doesNotMatch(summaryText, /Issues: none detected/);
  assert.match(summaryText, /Skipped Actions:/);

  const focused = focusReport(report, 'issues');
  assert.equal(focused.signals.networkFailures, 1);
  assert.equal(focused.networkFailures.failed, 1);
  assert.equal(focused.networkFailures.failures[0].status, 403);
  assert.equal(focused.skippedActions.length, 1);

  const focusedText = formatText(focused);
  assert.match(focusedText, /Network Failures: 1 failed/);
  assert.match(focusedText, /Skipped Actions \(1\):/);
  assert.match(focusedText, /Hydration failed/);
});

test('I2: loopback page with hydration uncaught error, 403 Fetch, and blocked destructive click surfaces all signals', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i2-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/api/secret') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>I2 Signal Test</title></head>
<body>
  <button id="del">Delete Record</button>
  <script>
    fetch('/api/secret');
    setTimeout(() => { throw new Error('Simulated hydration mismatch'); }, 20);
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const { status, stdout, stderr } = await runCli(
      [
        `http://127.0.0.1:${port}/`,
        '--private',
        '--click',
        '#del',
        '--wait-ms',
        '150',
        '--focus',
        'issues',
        '--format',
        'text',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(status, 0, `CLI exited ${status}: ${stderr}`);
    assert.match(stdout, /Signals: issues=\d+ uncaughtErrors=1 networkFailures=1 skippedActions=1/);
    assert.match(stdout, /Simulated hydration mismatch/);
    assert.match(stdout, /Network Failures: 1 failed/);
    assert.match(stdout, /Skipped Actions \(1\):/);
    assert.match(stdout, /destructive action blocked/i);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I3: Origin Storage Seeding (--storage-state / --local-storage)
// ============================================================================
test('I3: parseArgs and parseStorageStatePayload validate storage flags and reject non-inspect commands', () => {
  const parsed = parseArgs([
    'https://example.com/dashboard',
    '--storage-state',
    './state.json',
    '--local-storage',
    'token=abc=def==',
    '--local-storage',
    'theme=dark',
  ]);
  assert.equal(parsed.storageState, './state.json');
  assert.deepEqual(parsed.localStorage, [
    { key: 'token', value: 'abc=def==' },
    { key: 'theme', value: 'dark' },
  ]);

  assert.throws(() => parseArgs(['https://example.com', '--local-storage', '=nope']), {
    name: 'UsageError',
    exitCode: 2,
  });
  assert.throws(() => parseArgs(['https://example.com', '--local-storage', 'noequals']), {
    name: 'UsageError',
    exitCode: 2,
  });
  assert.throws(() => parseArgs(['runs', '--local-storage', 'a=b']), {
    name: 'UsageError',
    exitCode: 2,
  });
  assert.throws(() => parseArgs(['show', 'run-1', '--storage-state', 's.json']), {
    name: 'UsageError',
    exitCode: 2,
  });

  const valid = parseStorageStatePayload({
    cookies: [{ name: 'sid', value: 'secret-123', domain: '127.0.0.1', path: '/' }],
    origins: [
      {
        origin: 'http://127.0.0.1:3000',
        localStorage: [{ name: 'jwt', value: 'tok-xyz' }],
        sessionStorage: [{ name: 'tab', value: '1' }],
      },
    ],
  });
  assert.equal(valid.cookies.length, 1);
  assert.equal(valid.origins.length, 1);
  assert.throws(() => parseStorageStatePayload([]), { name: 'UsageError', exitCode: 2 });
});

test('I3: --local-storage and --storage-state authenticate SPA dashboard, skip cross-origin, and redact values', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i3-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>SPA Dashboard</title></head>
<body>
  <main id="app"></main>
  <script>
    const token = localStorage.getItem('access_token');
    const sess = sessionStorage.getItem('session_flag');
    const hasCookie = document.cookie.includes('session_id=');
    if (location.pathname.startsWith('/dashboard') && !token) {
      history.replaceState(null, '', '/');
      document.getElementById('app').innerHTML = '<h1>Public Home</h1>';
    } else {
      document.getElementById('app').innerHTML = '<h1>Authenticated Dashboard</h1><p id="flags">' + Boolean(sess) + ':' + Boolean(hasCookie) + '</p>';
    }
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const stateFile = path.join(testCwd, 'auth-state.json');
  const secretToken = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue999';
  const crossSecret = 'cross-origin-secret-never-seed';
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      cookies: [
        { name: 'session_id', value: 'cookie-secret-val-1234', domain: '127.0.0.1', path: '/' },
        { name: 'evil_cookie', value: crossSecret, domain: 'evil.example.com', path: '/' },
      ],
      origins: [
        {
          origin,
          localStorage: [{ name: 'access_token', value: secretToken }],
          sessionStorage: [{ name: 'session_flag', value: 'active-flag' }],
        },
        {
          origin: 'https://evil.example.com',
          localStorage: [{ name: 'leak', value: crossSecret }],
        },
      ],
    }),
  );

  try {
    // 1. --local-storage seeds before SPA boot scripts run and omits raw values from stdout
    const res1 = await runCli(
      [
        `${origin}/dashboard`,
        '--private',
        '--local-storage',
        `access_token=${secretToken}`,
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(res1.status, 0, `CLI exited ${res1.status}: ${res1.stderr}`);
    const out1 = JSON.parse(res1.stdout);
    assert.equal(out1.navigationDiverged, false);
    assert.equal(out1.auth?.status, 'authenticated');
    assert.equal(out1.headings?.items?.[0]?.text, 'Authenticated Dashboard');
    assert.equal(res1.stdout.includes(secretToken), false);

    // 2. --storage-state seeds matching cookies/localStorage/sessionStorage and skips cross-origin
    const res2 = await runCli(
      [
        `${origin}/dashboard`,
        '--private',
        '--storage-state',
        'auth-state.json',
        '--selector',
        '#flags',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(res2.status, 0, `CLI exited ${res2.status}: ${res2.stderr}`);
    const out2 = JSON.parse(res2.stdout);
    assert.equal(out2.navigationDiverged, false);
    assert.equal(out2.auth?.status, 'authenticated');
    assert.equal(out2.dom?.tree?.ownText, 'true:true');
    assert.ok(out2.warnings.some((w) => /Skipped 1 cookie\(s\)/.test(w)));
    assert.ok(out2.warnings.some((w) => /Skipped 1 origin storage block\(s\)/.test(w)));
    assert.equal(res2.stdout.includes(secretToken), false);
    assert.equal(res2.stdout.includes(crossSecret), false);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I4: Actionable touchTargetsBelow44 Element Details
// ============================================================================
test('I4: loopback mobile page collects bounded touchTargetsBelow44Items and surfaces sample + focus details', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i4-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Touch Target Test</title>
  <style>
    .tiny { display: inline-block; width: 32px; height: 28px; padding: 0; font-size: 12px; }
    .ok { display: inline-block; width: 48px; height: 48px; }
  </style>
</head>
<body>
  <button id="btn-small-1" class="tiny">Save</button>
  <button id="btn-small-2" class="tiny">Edit</button>
  <button id="btn-ok" class="ok">Submit OK</button>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const resJson = await runCli(
      [`http://127.0.0.1:${port}/`, '--private', '--mobile', '--timeout', '20000'],
      testCwd,
    );
    assert.equal(resJson.status, 0, `CLI exited ${resJson.status}: ${resJson.stderr}`);
    const out = JSON.parse(resJson.stdout);
    assert.equal(out.layout.touchTargetsBelow44, 2);
    assert.equal(out.layout.touchTargetsBelow44Sample.length, 2);
    assert.equal(out.layout.touchTargetsBelow44Sample[0].selector, 'button#btn-small-1.tiny');
    assert.equal(out.layout.touchTargetsBelow44Sample[0].width, 32);
    assert.equal(out.layout.touchTargetsBelow44Sample[0].height, 28);

    const resFocus = await runCli(
      [
        `http://127.0.0.1:${port}/`,
        '--private',
        '--mobile',
        '--focus',
        'issues',
        '--format',
        'text',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(resFocus.status, 0, `CLI exited ${resFocus.status}: ${resFocus.stderr}`);
    assert.match(resFocus.stdout, /touchTargetsBelow44=2/);
    assert.match(resFocus.stdout, /Touch targets below 44px \(2\):/);
    assert.match(resFocus.stdout, /32x28.*Save/);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I5: Suppress False-Positive scroll-lock-trap-risk on Open Modals & Sheets
// ============================================================================
test('I5: suppresses scroll-lock-trap-risk when open modal/dialog is visible, but flags non-modal scroll lock', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i5-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/modal-open') {
      res.end(`<!DOCTYPE html>
<html>
<head><title>Open Modal Scroll Lock</title></head>
<body style="overflow: hidden;">
  <div style="height: 2400px;">Long background content</div>
  <div role="dialog" aria-modal="true" style="position: fixed; inset: 40px; width: 280px; height: 220px; background: white;">
    <h2>Filter Sheet</h2>
    <button>Apply</button>
  </div>
</body>
</html>`);
      return;
    }
    res.end(`<!DOCTYPE html>
<html>
<head><title>Broken Scroll Trap</title></head>
<body style="overflow: hidden;">
  <div style="height: 2400px;">Long trapped content without modal</div>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const modalRes = await runCli(
      [`http://127.0.0.1:${port}/modal-open`, '--private', '--focus', 'issues', '--timeout', '20000'],
      testCwd,
    );
    assert.equal(modalRes.status, 0, `CLI exited ${modalRes.status}: ${modalRes.stderr}`);
    const modalOut = JSON.parse(modalRes.stdout);
    assert.equal(modalOut.scrollLock.locked, true);
    assert.equal(modalOut.scrollLock.modalOpen, true);
    assert.equal(modalOut.scrollLock.intentionalModalLock, true);
    assert.equal(modalOut.scrollLock.trapRisk, false);
    assert.equal(
      modalOut.issues.some((i) => i.code === 'scroll-lock-trap-risk'),
      false,
    );

    const trapRes = await runCli(
      [`http://127.0.0.1:${port}/trap`, '--private', '--focus', 'issues', '--timeout', '20000'],
      testCwd,
    );
    assert.equal(trapRes.status, 0, `CLI exited ${trapRes.status}: ${trapRes.stderr}`);
    const trapOut = JSON.parse(trapRes.stdout);
    assert.equal(trapOut.scrollLock.locked, true);
    assert.equal(trapOut.scrollLock.modalOpen, false);
    assert.equal(trapOut.scrollLock.intentionalModalLock, false);
    assert.equal(trapOut.scrollLock.trapRisk, true);
    assert.ok(trapOut.issues.some((i) => i.code === 'scroll-lock-trap-risk' && i.severity === 'error'));
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I6: Shell-Filterable Text Output & Lightweight --assert Verdict Flag
// ============================================================================
test('I6: parseArgs and evaluateAssertions validate rules and produce concise single/matrix verdicts', () => {
  const parsed = parseArgs([
    'https://example.com',
    '--assert',
    'no-horizontal-overflow',
    '--assert',
    'no-uncaught-errors',
    '--assert',
    'no-network-failures',
    '--assert',
    'no-navigation-divergence',
  ]);
  assert.deepEqual(parsed.assertRules, [
    'no-horizontal-overflow',
    'no-uncaught-errors',
    'no-network-failures',
    'no-navigation-divergence',
  ]);
  assert.throws(() => parseArgs(['https://example.com', '--assert', 'bad-rule']), {
    name: 'UsageError',
    exitCode: 2,
  });
  assert.throws(() => parseArgs(['runs', '--assert', 'no-uncaught-errors']), {
    name: 'UsageError',
    exitCode: 2,
  });

  const matrixReport = {
    navigationDiverged: true,
    target: { requestedUrl: 'https://example.com/a', finalUrl: 'https://example.com/b' },
    matrix: {
      snapshots: [
        {
          environment: { viewport: { width: 375, height: 667 } },
          page: { metrics: { horizontalOverflow: false, overflowElements: [] } },
          errors: { uncaught: [] },
          network: { summary: { failed: 0 }, failures: [] },
        },
        {
          environment: { viewport: { width: 768, height: 1024 } },
          page: {
            metrics: {
              horizontalOverflow: true,
              documentClientWidth: 768,
              documentScrollWidth: 776,
              overflowElements: [{ cssPath: 'div.-mx-4' }],
            },
          },
          errors: { uncaught: [{ text: 'Boom' }] },
          network: {
            summary: { failed: 1 },
            failures: [{ method: 'GET', url: 'https://example.com/api', status: 500 }],
          },
        },
      ],
    },
  };
  const res = evaluateAssertions(matrixReport, parsed.assertRules);
  assert.equal(res.ok, false);
  assert.equal(res.passed.length, 0);
  assert.equal(res.failures.length, 4);
  assert.equal(res.failures[0].message, '768: 8px overflow -> div.-mx-4');
  assert.match(res.failures[1].message, /768: 1 uncaught error\(s\): Boom/);
  assert.match(res.failures[2].message, /768: 1 network failure\(s\): GET https:\/\/example\.com\/api \[500\]/);
  assert.match(res.failures[3].message, /navigation diverged/);
});

test('I6: loopback matrix overflow triggers --assert no-horizontal-overflow exit 1 with grep-friendly verdict', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i6-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Matrix Overflow</title>
  <style>
    body { margin: 0; }
    .wide-only-md { width: 100%; }
    @media (min-width: 700px) and (max-width: 800px) {
      .wide-only-md { width: 780px; }
    }
  </style>
</head>
<body>
  <div id="box" class="wide-only-md">Content</div>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const failRes = await runCli(
      [
        `http://127.0.0.1:${port}/`,
        '--private',
        '--viewports',
        '375x667,768x1024',
        '--assert',
        'no-horizontal-overflow',
        '--format',
        'text',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(failRes.status, 1);
    assert.match(failRes.stdout, /viewport=375x667 overflow=no/);
    assert.match(failRes.stdout, /viewport=768x1024 overflow=YES/);
    assert.match(failRes.stdout, /Assertions: FAIL \(1\)/);
    assert.match(failRes.stdout, /FAIL \[no-horizontal-overflow\] 768: 12px overflow/);

    const passRes = await runCli(
      [
        `http://127.0.0.1:${port}/`,
        '--private',
        '--viewport',
        '375x667',
        '--assert',
        'no-horizontal-overflow',
        '--assert',
        'no-uncaught-errors',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(passRes.status, 0);
    const out = JSON.parse(passRes.stdout);
    assert.equal(out.assertions.ok, true);
    assert.deepEqual(out.assertions.passed, ['no-horizontal-overflow', 'no-uncaught-errors']);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I7: Screenshot Path/Overwrite Ergonomics & Matrix Scroll Reset
// ============================================================================
test('I7: --screenshot validates extensionless paths, auto-creates trailing-slash dirs, honors --overwrite, and resets matrix scroll', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i7-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>I7 Scroll & Screenshot</title></head>
<body>
  <div style="height: 3000px;">Tall Page</div>
  <script>
    window.scrollTo(0, 750);
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const targetUrl = `http://127.0.0.1:${port}/`;

  try {
    // 1. Extensionless non-directory path rejected with exit 2
    const badRes = await runCli(
      [targetUrl, '--managed', '--ephemeral', '--screenshot', 'noext-file'],
      testCwd,
    );
    assert.equal(badRes.status, 2);
    assert.match(badRes.stderr, /must end with \.png/i);

    // 2. Trailing slash directory auto-created inside CWD
    const dirRes = await runCli(
      [
        targetUrl,
        '--managed',
        '--ephemeral',
        '--screenshot',
        'shots-dir/',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(dirRes.status, 0, `CLI exited ${dirRes.status}: ${dirRes.stderr}`);
    const dirOut = JSON.parse(dirRes.stdout);
    const savedFiles = fs.readdirSync(path.join(testCwd, 'shots-dir'));
    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0], `${dirOut.run.id}.png`);

    // 3. No-overwrite default refuses existing file; --overwrite replaces it
    const existingShot = path.join(testCwd, 'fixed.png');
    fs.writeFileSync(existingShot, 'old-bytes');
    const refuseRes = await runCli(
      [targetUrl, '--managed', '--ephemeral', '--screenshot', 'fixed.png'],
      testCwd,
    );
    assert.equal(refuseRes.status, 2);
    assert.match(refuseRes.stderr, /Refusing to overwrite/i);

    const overwriteRes = await runCli(
      [
        targetUrl,
        '--managed',
        '--ephemeral',
        '--screenshot',
        'fixed.png',
        '--overwrite',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(overwriteRes.status, 0, `CLI exited ${overwriteRes.status}: ${overwriteRes.stderr}`);
    assert.ok(fs.statSync(existingShot).size > 100);

    // 4. --viewports matrix resets scrollY to 0 on each viewport
    const matrixOutFile = path.join(testCwd, 'matrix-report.json');
    const matrixRes = await runCli(
      [
        targetUrl,
        '--managed',
        '--ephemeral',
        '--viewports',
        '375x667,1280x800',
        '--out',
        'matrix-report.json',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(matrixRes.status, 0, `CLI exited ${matrixRes.status}: ${matrixRes.stderr}`);
    const fullMatrix = JSON.parse(fs.readFileSync(matrixOutFile, 'utf8'));
    assert.equal(fullMatrix.matrix.snapshots.length, 2);
    for (const snap of fullMatrix.matrix.snapshots) {
      assert.equal(snap.page.metrics.scrollY, 0);
    }
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// I8: Auto-Scroll Into View for Explicit Interactions & --wait-visible
// ============================================================================
test('I8: --click auto-scrolls offscreen visible button, keeps display:none skipped, and --wait-visible waits for visibility', async (t) => {
  if (!hasBrowser()) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return;
  }
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-i8-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>I8 Auto-Scroll & Wait-Visible</title></head>
<body>
  <div id="status">initial</div>
  <div id="delayed-banner" style="display: none;">Visible Now</div>
  <div id="hidden-forever" style="display: none;">Always Hidden</div>
  <button id="hidden-btn" style="display: none;">Hidden Action</button>
  <div style="height: 2500px;">Spacer</div>
  <button id="offscreen-btn" onclick="document.getElementById('status').textContent = 'clicked'">Offscreen Action</button>
  <script>
    setTimeout(() => {
      document.getElementById('delayed-banner').style.display = 'block';
    }, 500);
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const targetUrl = `http://127.0.0.1:${port}/`;

  try {
    // 1. Auto-scroll + click offscreen button AND wait for delayed visible element
    const clickRes = await runCli(
      [
        targetUrl,
        '--private',
        '--wait-for',
        '#delayed-banner',
        '--wait-visible',
        '--click',
        '#offscreen-btn',
        '--selector',
        '#status',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(clickRes.status, 0, `CLI exited ${clickRes.status}: ${clickRes.stderr}`);
    const clickOut = JSON.parse(clickRes.stdout);
    assert.equal(clickOut.interactions.performed, 1);
    assert.equal(clickOut.signals.skippedActions, 0);
    assert.equal(clickOut.dom.tree.ownText, 'clicked');

    // 2. Truly hidden display:none button is still skipped
    const hiddenRes = await runCli(
      [
        targetUrl,
        '--private',
        '--click',
        '#hidden-btn',
        '--timeout',
        '20000',
      ],
      testCwd,
    );
    assert.equal(hiddenRes.status, 0, `CLI exited ${hiddenRes.status}: ${hiddenRes.stderr}`);
    const hiddenOut = JSON.parse(hiddenRes.stdout);
    assert.equal(hiddenOut.interactions.performed, 0);
    assert.equal(hiddenOut.signals.skippedActions, 1);
    assert.match(hiddenOut.interactions.skippedActions[0].reason, /hidden or outside the viewport/i);

    // 3. --wait-visible warns when element exists in DOM but remains display:none
    const waitTimeoutRes = await runCli(
      [
        targetUrl,
        '--private',
        '--wait-for',
        '#hidden-forever',
        '--wait-visible',
        '--timeout',
        '900',
      ],
      testCwd,
    );
    assert.equal(waitTimeoutRes.status, 0, `CLI exited ${waitTimeoutRes.status}: ${waitTimeoutRes.stderr}`);
    const waitTimeoutOut = JSON.parse(waitTimeoutRes.stdout);
    assert.ok(
      waitTimeoutOut.warnings.some((w) =>
        /Selector did not become visible before timeout: #hidden-forever/.test(w),
      ),
    );
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true });
  }
});
