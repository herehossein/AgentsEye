import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../../dist/agentsEye.mjs';

const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));

test('parseArgs rejects --summary-only combined with --exclude', () => {
  assert.throws(
    () => parseArgs(['http://127.0.0.1/', '--summary-only', '--exclude', 'network']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.match(err.message, /--summary-only cannot be combined with --full, --focus, --include or --exclude/);
      return true;
    },
  );
});

test('parseArgs rejects --delta combined with --full, --focus, or --summary-only', () => {
  assert.throws(
    () => parseArgs(['http://127.0.0.1/', '--delta', '--full']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.match(err.message, /--delta cannot be combined with --full, --focus or --summary-only/);
      return true;
    },
  );

  assert.throws(
    () => parseArgs(['http://127.0.0.1/', '--delta', '--focus', 'issues']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.match(err.message, /--delta cannot be combined with --full, --focus or --summary-only/);
      return true;
    },
  );

  assert.throws(
    () => parseArgs(['http://127.0.0.1/', '--delta', '--summary-only']),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.match(err.message, /--delta cannot be combined with --full, --focus or --summary-only/);
      return true;
    },
  );
});

test('parseArgs enforces exact 50 action cap', () => {
  const valid50 = [];
  for (let i = 0; i < 50; i++) {
    valid50.push('--click', `@e${i + 1}`);
  }
  const parsed = parseArgs(['http://127.0.0.1/', ...valid50]);
  assert.equal(parsed.actions.length, 50);

  const invalid51 = [...valid50, '--click', '@e51'];
  assert.throws(
    () => parseArgs(['http://127.0.0.1/', ...invalid51]),
    (err) => {
      assert.equal(err.name, 'UsageError');
      assert.match(err.message, /At most 50 explicit interactions are allowed/);
      return true;
    },
  );
});

test('CLI subprocess exits with code 2 on flag collisions and action cap', () => {
  const res1 = spawnSync(process.execPath, [bundle, 'http://127.0.0.1/', '--summary-only', '--exclude', 'network'], {
    encoding: 'utf8',
  });
  assert.equal(res1.status, 2);
  assert.match(res1.stderr, /--summary-only cannot be combined with --full, --focus, --include or --exclude/);

  const res2 = spawnSync(process.execPath, [bundle, 'http://127.0.0.1/', '--delta', '--full'], {
    encoding: 'utf8',
  });
  assert.equal(res2.status, 2);
  assert.match(res2.stderr, /--delta cannot be combined with --full, --focus or --summary-only/);

  const actions51 = [];
  for (let i = 0; i < 51; i++) {
    actions51.push('--click', `@e${i + 1}`);
  }
  const res3 = spawnSync(process.execPath, [bundle, 'http://127.0.0.1/', ...actions51], {
    encoding: 'utf8',
  });
  assert.equal(res3.status, 2);
  assert.match(res3.stderr, /At most 50 explicit interactions are allowed/);
});
