import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SCRIPT_PATH = path.resolve('dist/agentsEye.mjs');

function createTempWorkspace() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-clean-test-'));
  const runsDir = path.join(tmpDir, '.agentsEye', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  // Cleanup searches OS-temp roots too; changing cwd alone does not isolate the fixture.
  const cliEnv = {
    ...process.env,
    AGENTSEYE_DATA_DIR: path.join(tmpDir, 'data'),
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
  };
  return { tmpDir, runsDir, cliEnv };
}

test('bare clean exits with code 2 and deletes nothing', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  try {
    const dummyRun = path.join(runsDir, 'dummy-run');
    fs.mkdirSync(dummyRun);
    
    const res = spawnSync(process.execPath, [SCRIPT_PATH, 'clean'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    
    assert.equal(res.status, 2, `Bare clean should exit with code 2, got ${res.status}`);
    assert.match(res.stderr + res.stdout, /Usage:\s*clean/i);
    assert.ok(fs.existsSync(dummyRun), 'Bare clean must delete nothing');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clean <run-id> deletes only the specified run', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  try {
    const run1 = path.join(runsDir, 'run-1');
    const run2 = path.join(runsDir, 'run-2');
    fs.mkdirSync(run1);
    fs.mkdirSync(run2);
    
    const res = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', 'run-1'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    
    assert.equal(res.status, 0);
    assert.ok(!fs.existsSync(run1), 'run-1 should have been removed');
    assert.ok(fs.existsSync(run2), 'run-2 should still exist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clean <run-id-1> <run-id-2> deletes multiple specified runs', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  try {
    const run1 = path.join(runsDir, 'run-1');
    const run2 = path.join(runsDir, 'run-2');
    const run3 = path.join(runsDir, 'run-3');
    fs.mkdirSync(run1);
    fs.mkdirSync(run2);
    fs.mkdirSync(run3);
    
    const res = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', 'run-1', 'run-2'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    
    assert.equal(res.status, 0);
    assert.ok(!fs.existsSync(run1), 'run-1 should have been removed');
    assert.ok(!fs.existsSync(run2), 'run-2 should have been removed');
    assert.ok(fs.existsSync(run3), 'run-3 should still exist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clean --older-than removes only runs older than threshold', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  try {
    const oldRun = path.join(runsDir, 'old-run');
    const newRun = path.join(runsDir, 'new-run');
    fs.mkdirSync(oldRun);
    fs.mkdirSync(newRun);
    
    const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(oldRun, threeHoursAgo, threeHoursAgo);
    
    const res = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', '--older-than', '1h'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    
    assert.equal(res.status, 0);
    assert.ok(!fs.existsSync(oldRun), 'old-run should have been removed');
    assert.ok(fs.existsSync(newRun), 'new-run should still exist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clean --all removes all runs in workspace', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  try {
    const run1 = path.join(runsDir, 'run-1');
    const run2 = path.join(runsDir, 'run-2');
    fs.mkdirSync(run1);
    fs.mkdirSync(run2);
    
    const res = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', '--all'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    
    assert.equal(res.status, 0);
    assert.ok(!fs.existsSync(run1), 'run-1 should have been removed');
    assert.ok(!fs.existsSync(run2), 'run-2 should have been removed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cleanup CLI fixtures preserve saved runs in the parent temp namespace', () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  const parentEnv = { ...process.env, AGENTSEYE_DATA_DIR: cliEnv.AGENTSEYE_DATA_DIR };
  const parentId = `cleanup-parent-${randomUUID()}`;
  const parentRun = path.join(os.tmpdir(), '.agentsEye', 'runs', parentId);
  const localId = `${parentId}-local`;
  try {
    fs.mkdirSync(parentRun, { recursive: true });
    fs.writeFileSync(
      path.join(parentRun, 'report.json'),
      JSON.stringify({
        ok: true,
        schemaVersion: '1.0',
        target: { title: 'Unrelated saved report' },
        run: { id: parentId },
      })
    );
    const before = spawnSync(process.execPath, [SCRIPT_PATH, 'show', parentId, 'target.title'], {
      cwd: os.tmpdir(),
      env: parentEnv,
      encoding: 'utf8',
    });
    assert.equal(before.status, 0, before.stderr);
    assert.equal(JSON.parse(before.stdout).data, 'Unrelated saved report');

    const localRun = path.join(runsDir, localId);
    fs.mkdirSync(localRun);
    fs.writeFileSync(
      path.join(localRun, 'report.json'),
      JSON.stringify({ ok: true, schemaVersion: '1.0', run: { id: localId } })
    );

    const cleanup = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', '--all'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(cleanup.status, 0, cleanup.stderr);

    const local = spawnSync(process.execPath, [SCRIPT_PATH, 'show', localId, 'run.id'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.notEqual(local.status, 0, 'The disposable fixture run must be removed');

    const show = spawnSync(process.execPath, [SCRIPT_PATH, 'show', parentId, 'target.title'], {
      cwd: os.tmpdir(),
      env: parentEnv,
      encoding: 'utf8',
    });
    assert.equal(show.status, 0, show.stderr);
    assert.equal(JSON.parse(show.stdout).data, 'Unrelated saved report');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(parentRun, { recursive: true, force: true });
  }
});

test('clean rejects conflicting modes or invalid IDs with exit code 2', () => {
  const { tmpDir, cliEnv } = createTempWorkspace();
  try {
    const resConflict1 = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', 'run-1', '--all'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(resConflict1.status, 2);

    const resConflict2 = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', '--all', '--older-than', '1h'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(resConflict2.status, 2);

    const resInvalidId = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', '../escape'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(resInvalidId.status, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function lockRunForDeletionFailure(dirPath, filePath) {
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o500);
    return async () => {
      try { fs.chmodSync(dirPath, 0o700); } catch {}
    };
  }
  const locker = spawn('powershell', [
    '-NoProfile',
    '-Command',
    `$s = [System.IO.File]::Open('${filePath.replace(/'/g, "''")}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output 'LOCKED'; Start-Sleep -Seconds 30`,
  ]);
  let stdout = '';
  let stderr = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for Windows file lock on ${filePath}: ${stderr}`)),
      15_000,
    );
    const finish = (err) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    locker.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.includes('LOCKED')) finish();
    });
    locker.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    locker.on('error', finish);
    locker.on('exit', (code) => {
      if (!stdout.includes('LOCKED')) {
        finish(new Error(`Locker exited early (${code}): ${stderr}`));
      }
    });
  });
  return async () => {
    if (locker.exitCode === null && locker.signalCode === null) {
      const closed = new Promise((resolve) => {
        const t = setTimeout(resolve, 2_000);
        locker.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      locker.kill();
      await closed;
    }
  };
}

test('clean in text mode prints failed paths and exits with code 1', async () => {
  const { tmpDir, runsDir, cliEnv } = createTempWorkspace();
  const runId = 'run-fail-target';
  const runPath = path.join(runsDir, runId);
  fs.mkdirSync(runPath, { recursive: true });
  const reportPath = path.join(runPath, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, run: { id: runId } }));

  const releaseLock = await lockRunForDeletionFailure(runPath, reportPath);

  try {
    const textRes = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', runId, '--format', 'text'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(textRes.status, 1, `Clean failures must exit with code 1, got ${textRes.status}`);
    assert.match(textRes.stdout, /^Cleaned 0 run\(s\)\. Browser profiles were not removed\./);
    assert.doesNotMatch(textRes.stdout, /run directories\./);
    assert.match(textRes.stdout, /Failed to clean:/i);
    assert.match(textRes.stdout, /Failed to clean:\r?\n  .+:\s+\S+/);
    assert.ok(textRes.stdout.includes(runPath) || textRes.stdout.includes(runId));

    const jsonRes = spawnSync(process.execPath, [SCRIPT_PATH, 'clean', runId, '--format', 'json'], {
      cwd: tmpDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(jsonRes.status, 1);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(Array.isArray(parsed.failures) && parsed.failures.length > 0);
    assert.match(parsed.failures[0], /:\s+\S+/);
  } finally {
    await releaseLock();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function runBundleScript(expression, env) {
  const code = `import { createRun, persistRun, readRun } from ${JSON.stringify(pathToFileURL(SCRIPT_PATH).href)};
    console.log(JSON.stringify(await (${expression})));`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr || res.error?.message);
  return JSON.parse(res.stdout);
}

function createTimestampedSession(base, profileId, isoSecond, suffix = 'abcdef123456') {
  const id = `2026-01-01T00-00-${String(isoSecond).padStart(2, '0')}-000Z-example-com-${suffix}`;
  const dir = path.join(base, 'profiles', profileId, 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'report.json'),
    JSON.stringify({ ok: true, schemaVersion: '1.0', run: { id }, dom: null }),
  );
  return { id, dir };
}

function countAllProfileSessions(base) {
  const profilesDir = path.join(base, 'profiles');
  if (!fs.existsSync(profilesDir)) return 0;
  let total = 0;
  for (const profile of fs.readdirSync(profilesDir)) {
    const sessionsDir = path.join(profilesDir, profile, 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;
    total += fs.readdirSync(sessionsDir).length;
  }
  return total;
}

test('createRun enforces a 32-session global rolling cap across profiles while preserving persistent browser state', () => {
  const { tmpDir, cliEnv } = createTempWorkspace();
  const dataDir = cliEnv.AGENTSEYE_DATA_DIR;
  try {
    // Profile p1 holds the 3 oldest sessions (01..03) AND a persistent browser state folder.
    const browserCookies = path.join(dataDir, 'profiles', 'p1', 'browser', 'cookies.sqlite');
    fs.mkdirSync(path.dirname(browserCookies), { recursive: true });
    fs.writeFileSync(browserCookies, 'persistent-auth');

    const oldest = [];
    for (let i = 1; i <= 3; i++) {
      oldest.push(createTimestampedSession(dataDir, 'p1', i));
    }
    for (let i = 4; i <= 20; i++) {
      createTimestampedSession(dataDir, 'p2', i);
    }
    for (let i = 21; i <= 34; i++) {
      createTimestampedSession(dataDir, 'p3', i);
    }
    assert.equal(countAllProfileSessions(dataDir), 34);

    const created = runBundleScript(
      `(async () => {
        const run = await createRun({ profileId: 'p4', url: 'https://example.org' });
        await persistRun({ ok: true, schemaVersion: '1.0', dom: null }, run);
        return run;
      })()`,
      cliEnv,
    );

    assert.equal(countAllProfileSessions(dataDir), 32, 'Total sessions across all profiles must be capped at 32');
    for (const old of oldest) {
      assert.ok(!fs.existsSync(old.dir), `Oldest session ${old.id} should be pruned`);
    }
    assert.ok(!fs.existsSync(path.join(dataDir, 'profiles', 'p1', 'sessions')), 'Empty sessions dir should be removed');
    assert.equal(fs.readFileSync(browserCookies, 'utf8'), 'persistent-auth', 'Persistent browser data must remain untouched');
    assert.ok(fs.existsSync(created.report), 'Newly created run must remain intact');
    const loaded = runBundleScript(`readRun(${JSON.stringify(created.id)})`, cliEnv);
    assert.equal(loaded.run.id, created.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AGENTSEYE_MAX_SESSIONS configures cap and removes orphan empty profile directories', () => {
  const { tmpDir, cliEnv } = createTempWorkspace();
  const dataDir = cliEnv.AGENTSEYE_DATA_DIR;
  const customEnv = { ...cliEnv, AGENTSEYE_MAX_SESSIONS: '5' };
  try {
    const s1 = createTimestampedSession(dataDir, 'orphan-cdp', 1);
    const s2 = createTimestampedSession(dataDir, 'orphan-cdp', 2);
    const s3 = createTimestampedSession(dataDir, 'orphan-cdp', 3);
    const s4 = createTimestampedSession(dataDir, 'orphan-cdp', 4);
    const s5 = createTimestampedSession(dataDir, 'active-profile', 5);
    assert.equal(countAllProfileSessions(dataDir), 5);

    for (let step = 0; step < 4; step++) {
      runBundleScript(
        `(async () => {
          const run = await createRun({ profileId: 'active-profile', url: 'http://localhost:3000' });
          await persistRun({ ok: true, schemaVersion: '1.0', dom: null }, run);
          return run;
        })()`,
        customEnv,
      );
    }

    assert.equal(countAllProfileSessions(dataDir), 5);
    for (const pruned of [s1, s2, s3, s4]) {
      assert.ok(!fs.existsSync(pruned.dir));
    }
    assert.ok(!fs.existsSync(path.join(dataDir, 'profiles', 'orphan-cdp')), 'Orphan profile with no browser dir should be removed');
    assert.ok(fs.existsSync(s5.dir));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-pruning isolates temp vs user storage, skips private/ephemeral, and tolerates locked files', async () => {
  const { tmpDir, cliEnv } = createTempWorkspace();
  const dataDir = cliEnv.AGENTSEYE_DATA_DIR;
  const tempBase = path.join(tmpDir, '.agentsEye');
  let releaseLock;
  try {
    // 34 user-storage sessions
    for (let i = 1; i <= 34; i++) {
      createTimestampedSession(dataDir, 'user-p', i);
    }
    // Private and ephemeral runs must not prune retained storage
    runBundleScript(`createRun({ private: true })`, cliEnv);
    const ephemeralRun = runBundleScript(`createRun({ ephemeral: true })`, cliEnv);
    assert.equal(
      fs.readdirSync(path.join(dataDir, 'profiles', 'user-p', 'sessions')).length,
      34,
      'Ephemeral/private runs must not prune existing retained sessions',
    );
    fs.rmSync(ephemeralRun.directory, { recursive: true, force: true });
    assert.equal(countAllProfileSessions(dataDir), 34);

    // Temp mode prunes OS-temp base down to 32 without touching user storage
    for (let i = 1; i <= 34; i++) {
      createTimestampedSession(tempBase, 'temp-p', i);
    }
    runBundleScript(`createRun({ temp: true, profileId: 'temp-p' })`, cliEnv);
    assert.equal(countAllProfileSessions(tempBase), 32);
    assert.equal(countAllProfileSessions(dataDir), 34, '--temp runs must not prune non-temp storage');

    // Locked old file during pruning must not abort createRun
    const lockEnv = { ...cliEnv, AGENTSEYE_MAX_SESSIONS: '2' };
    const lockBase = path.join(tmpDir, 'lock-data');
    lockEnv.AGENTSEYE_DATA_DIR = lockBase;
    const lockedSession = createTimestampedSession(lockBase, 'lock-p', 1);
    const unlockedSession = createTimestampedSession(lockBase, 'lock-p', 2);
    const lockedFile = path.join(lockedSession.dir, 'report.json');

    releaseLock = await lockRunForDeletionFailure(lockedSession.dir, lockedFile);

    const created = runBundleScript(`createRun({ profileId: 'lock-p' })`, lockEnv);
    assert.ok(fs.existsSync(created.directory), 'New run creation must succeed even if old session deletion fails');
    assert.ok(fs.existsSync(unlockedSession.dir));
  } finally {
    await releaseLock?.();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
