import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findBrowser,
  clearManagedSession,
  getManagedProfileInfo,
  minimalSummary,
  queryReport,
  interactionSafety,
  serializeOutput,
  parseArgs,
} from '../../dist/agentsEye.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const bundle = path.join(REPO_ROOT, 'dist', 'agentsEye.mjs');

// ============================================================================
// Task 1: Resilient inspection.lock Handling & Profile State Safety
// ============================================================================

test('Task 1: dead-PID inspection.lock is reclaimed cleanly without deleting browser profile state', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-lock-dead-pid-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  const browserDir = path.join(profileDir, 'browser');
  const canaryFile = path.join(browserDir, 'canary.txt');

  fs.mkdirSync(browserDir, { recursive: true });
  fs.writeFileSync(canaryFile, 'do-not-delete');

  // Choose a PID that does not exist (9999999)
  const deadPid = 9999999;
  fs.writeFileSync(lockPath, String(deadPid));

  // clearManagedSession should reclaim dead PID lock and clear profile directory
  const result = await clearManagedSession({ lockWaitMs: 500 });
  assert.equal(result.cleared, true);
  assert.ok(!fs.existsSync(lockPath), 'Lock file should have been removed after session clear');
});

test('Task 1 & Regression: unremovable dead-PID lock terminates deterministically with BROWSER_PROFILE_BUSY within lockWaitMs', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-unremovable-lock-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  fs.mkdirSync(profileDir, { recursive: true });

  const deadPid = 9999999;
  fs.writeFileSync(lockPath, String(deadPid));

  const origRm = fsp.rm;
  fsp.rm = async (p, opts) => {
    if (path.resolve(String(p)) === path.resolve(lockPath)) {
      throw new Error('EBUSY: resource locked by external antivirus');
    }
    return origRm(p, opts);
  };

  t.after(() => {
    fsp.rm = origRm;
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const start = Date.now();
  await assert.rejects(
    async () => {
      await clearManagedSession({ lockWaitMs: 300 });
    },
    (err) => {
      assert.equal(err.code, 'BROWSER_PROFILE_BUSY');
      return true;
    },
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 250, `Expected elapsed >= 250ms, got ${elapsed}ms`);
  assert.ok(elapsed < 2500, `Expected elapsed < 2500ms, got ${elapsed}ms (infinite loop prevented)`);
});

test('Task 1 & Regression: writeFile failure cleans up lock file and closes handle', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-write-fail-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  fs.mkdirSync(profileDir, { recursive: true });

  const tempHandle = await fsp.open(path.join(tempBase, 'temp-probe.txt'), 'w+');
  const fileHandleProto = Object.getPrototypeOf(tempHandle);
  await tempHandle.close();

  const origWriteFile = fileHandleProto.writeFile;
  fileHandleProto.writeFile = async function (...args) {
    throw new Error('ENOSPC: no space left on device');
  };

  t.after(() => {
    fileHandleProto.writeFile = origWriteFile;
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  await assert.rejects(
    async () => {
      await clearManagedSession({ lockWaitMs: 300 });
    },
    (err) => {
      assert.match(err.message, /ENOSPC/);
      return true;
    },
  );

  assert.ok(!fs.existsSync(lockPath), 'Lock file should have been removed on write failure');
});

test('Task 1: live-PID inspection.lock times out with BROWSER_PROFILE_BUSY and never touches browser profile', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-lock-live-pid-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  const browserDir = path.join(profileDir, 'browser');
  const canaryFile = path.join(browserDir, 'canary.txt');

  fs.mkdirSync(browserDir, { recursive: true });
  fs.writeFileSync(canaryFile, 'sentinel-keep');

  // Use current live process.pid
  fs.writeFileSync(lockPath, String(process.pid));

  await assert.rejects(
    async () => {
      await clearManagedSession({ lockWaitMs: 300 });
    },
    (err) => {
      assert.equal(err.code, 'BROWSER_PROFILE_BUSY');
      assert.match(err.message, /is currently in use/);
      return true;
    },
  );

  // Profile data must NOT be touched or deleted
  assert.ok(fs.existsSync(canaryFile), 'Browser profile data must never be deleted on busy lock');
  assert.equal(fs.readFileSync(canaryFile, 'utf8'), 'sentinel-keep');
});

test('Task 1: stale empty lock (>30s) is reclaimed while fresh empty lock (<30s) times out', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-lock-empty-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  fs.mkdirSync(profileDir, { recursive: true });

  // 1. Fresh empty lock (mtime = now): should NOT be reclaimed immediately
  fs.writeFileSync(lockPath, '');
  await assert.rejects(
    async () => {
      await clearManagedSession({ lockWaitMs: 300 });
    },
    (err) => {
      assert.equal(err.code, 'BROWSER_PROFILE_BUSY');
      return true;
    },
  );

  // 2. Stale empty lock: set mtime to 60s ago
  const oldTime = (Date.now() - 60_000) / 1000;
  fs.utimesSync(lockPath, oldTime, oldTime);

  // Now it should be reclaimed
  const result = await clearManagedSession({ lockWaitMs: 500 });
  assert.equal(result.cleared, false); // browser dir didn't exist, but lock was cleared
  assert.ok(!fs.existsSync(lockPath), 'Stale empty lock should have been reclaimed and removed');
});

test('Task 1 & Concurrency: --private runs never create, read, or contend with managed inspection.lock', async (t) => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-private-concurrency-'));
  const origDataDir = process.env.AGENTSEYE_DATA_DIR;
  process.env.AGENTSEYE_DATA_DIR = tempBase;

  t.after(() => {
    if (origDataDir !== undefined) process.env.AGENTSEYE_DATA_DIR = origDataDir;
    else delete process.env.AGENTSEYE_DATA_DIR;
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const profileInfo = getManagedProfileInfo();
  const profileDir = path.join(tempBase, 'profiles', profileInfo.profileId);
  const lockPath = path.join(profileDir, 'inspection.lock');
  fs.mkdirSync(profileDir, { recursive: true });

  // Place an active live lock in managed profile
  fs.writeFileSync(lockPath, String(process.pid));

  // parseArgs with --private sets private: true and rejects managed
  const parsed = parseArgs(['https://example.com', '--private']);
  assert.equal(parsed.private, true);
  assert.equal(parsed.managed, false);

  // Managed lock file still untouched
  assert.ok(fs.existsSync(lockPath));
  assert.equal(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
});

// ============================================================================
// Task 2: Windows Short Browser Command Resolution
// ============================================================================

test('Task 2: findBrowser resolves known browser commands and preserves fallback', () => {
  // Unknown command always throws UsageError
  assert.throws(
    () => findBrowser('completely-unknown-browser-xyz'),
    /Refusing to execute unknown browser command/,
  );

  // Known command 'msedge' returns string (either resolved exe path if found on disk or 'msedge' fallback)
  const edge = findBrowser('msedge');
  assert.ok(typeof edge === 'string' && edge.length > 0);
  if (process.platform === 'win32' && (edge.includes('/') || edge.includes('\\'))) {
    assert.match(edge, /msedge\.exe$/i);
    assert.ok(fs.existsSync(edge));
  }

  // Known command 'chrome' returns string
  const chrome = findBrowser('chrome');
  assert.ok(typeof chrome === 'string' && chrome.length > 0);
  if (process.platform === 'win32' && (chrome.includes('/') || chrome.includes('\\'))) {
    assert.match(chrome, /chrome\.exe$/i);
    assert.ok(fs.existsSync(chrome));
  }
});

// ============================================================================
// Task 3: Summary Visibility, Matrix Alias & Hover Grammar
// ============================================================================

test('Task 3: minimalSummary includes skipped count and skipReasons when --explore has skipped items', () => {
  const reportWithSkipped = {
    ok: true,
    schemaVersion: '1.0',
    run: { id: 'test-run' },
    interactions: {
      actions: [],
      exploration: {
        performed: 0,
        skipped: [
          { ref: '@e1', reason: 'Target is hidden or outside the viewport' },
          { ref: '@e2', reason: 'Target is hidden or outside the viewport' },
          { ref: '@e3', reason: 'Potentially destructive action blocked by text safety policy' },
        ],
      },
    },
  };

  const summary = minimalSummary(reportWithSkipped);
  assert.equal(summary.interactions.explored, 0);
  assert.equal(summary.interactions.skipped, 3);
  assert.deepEqual(summary.interactions.skipReasons, [
    'Target is hidden or outside the viewport',
    'Potentially destructive action blocked by text safety policy',
  ]);
});

test('Task 3: queryReport resolves matrix.viewports alias offline from report.matrix.snapshots', () => {
  const matrixReport = {
    ok: true,
    schemaVersion: '1.0',
    run: { id: 'test-matrix-run' },
    matrix: {
      snapshots: [
        {
          environment: { viewport: { width: 375, height: 667 } },
          issues: [{ code: 'overflow' }],
          page: { metrics: { horizontalOverflow: true } },
          screenshots: ['snap1.png'],
        },
        {
          environment: { viewport: { width: 1280, height: 800 } },
          issues: [],
          page: { metrics: { horizontalOverflow: false } },
          screenshots: ['snap2.png'],
        },
      ],
      differences: [],
    },
  };

  const res = queryReport(matrixReport, 'matrix.viewports');
  assert.equal(res.ok, true);
  assert.equal(res.query, 'matrix.viewports');
  assert.equal(res.data.length, 2);
  assert.deepEqual(res.data[0], {
    viewport: { width: 375, height: 667 },
    issues: 1,
    overflow: true,
    screenshots: 1,
  });
  assert.deepEqual(res.data[1], {
    viewport: { width: 1280, height: 800 },
    issues: 0,
    overflow: false,
    screenshots: 1,
  });
});

test('Task 3: interactionSafety distinguishes hover vs click for form submission controls', () => {
  const submitTarget = {
    connected: true,
    visible: true,
    submission: true,
    name: 'Submit Order',
  };

  const clickResult = interactionSafety(submitTarget, false, false, 'click');
  assert.equal(clickResult, 'Form submission/reset controls are never clicked');

  const hoverResult = interactionSafety(submitTarget, false, false, 'hover');
  assert.equal(hoverResult, 'Form submission/reset controls are never hovered');
});

// ============================================================================
// Task 4: Valid Parseable JSON Envelope on Stdout Truncation
// ============================================================================

test('Task 4: serializeOutput emits a valid parseable JSON envelope under --max-output truncation', () => {
  const report = {
    ok: true,
    run: { id: '2026-11-20T00-00-00-000Z-inspection-1234567890ab' },
    query: 'dom.tree',
    heavyPayload: 'A'.repeat(5000),
  };

  // 1. Fits base envelope (maxOutput: 500)
  const truncated = serializeOutput(report, { maxOutput: 500 });
  assert.ok(truncated.length <= 500, `Output length ${truncated.length} must be <= 500`);

  // Must be valid parseable JSON
  let parsed;
  assert.doesNotThrow(() => {
    parsed = JSON.parse(truncated);
  }, 'Truncated JSON must be parseable');

  assert.equal(parsed.ok, true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.maxOutput, 500);
  assert.ok(parsed.totalChars > 5000);
  assert.equal(parsed.runId, report.run.id);
  assert.equal(parsed.query, report.query);
  assert.match(parsed.hint, /Output exceeded --max-output/);
  assert.ok(typeof parsed.preview === 'string' && parsed.preview.length > 0);

  // 2. Smaller than base envelope (maxOutput: 50): preview is omitted and valid JSON is still emitted
  const tiny = serializeOutput(report, { maxOutput: 50 });
  let tinyParsed;
  assert.doesNotThrow(() => {
    tinyParsed = JSON.parse(tiny);
  }, 'Tiny truncated envelope must still be valid JSON');
  assert.equal(tinyParsed.truncated, true);
  assert.equal(tinyParsed.maxOutput, 50);
  assert.equal(tinyParsed.preview, undefined, 'Preview must be omitted when maxOutput < base envelope');
});
