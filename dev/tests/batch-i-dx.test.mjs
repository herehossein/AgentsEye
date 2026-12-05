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
  findBrowser,
  focusReport,
  formatText,
  minimalSummary,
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
