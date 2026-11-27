import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));
const fixtureBase = process.env.AGENTSEYE_TEST_TMPDIR || path.join(os.tmpdir(), 'opencode');

function workspace(t) {
  fs.mkdirSync(fixtureBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(fixtureBase, 'agentseye-storage-boundaries-'));
  const cwd = path.join(root, 'project');
  const data = path.join(root, 'data');
  fs.mkdirSync(cwd);
  const env = {
    ...process.env,
    AGENTSEYE_DATA_DIR: data,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    LOCALAPPDATA: path.join(root, 'home', 'AppData', 'Local'),
    XDG_DATA_HOME: path.join(root, 'home', '.local', 'share'),
    TEMP: root,
    TMP: root,
    TMPDIR: root,
  };
  delete env.AGENTSEYE_TEMP;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = (args) =>
    spawnSync(process.execPath, [bundle, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
  const api = (expression, timeout = 10000) => {
    const code = `import fs from 'node:fs';
      import fsp from 'node:fs/promises';
      import path from 'node:path';
      import {createRun, persistRun, readRun, cleanRuns} from ${JSON.stringify(pathToFileURL(bundle).href)};
      try { console.log(JSON.stringify(await (${expression}))); }
      catch (error) { console.log(JSON.stringify({error: error.name, code: error.code, exitCode: error.exitCode, message: error.message})); }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd,
      env,
      encoding: 'utf8',
      timeout,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  return { root, cwd, data, env, cli, api };
}

function savedReport(directory, id = 'protected-run', title = 'Protected evidence') {
  const run = path.join(directory, id);
  fs.mkdirSync(run, { recursive: true });
  const report = path.join(run, 'report.json');
  const bytes = JSON.stringify({
    ok: true,
    schemaVersion: '1.0',
    run: { id },
    target: { title },
    dom: null,
  });
  fs.writeFileSync(report, bytes);
  return { id, directory: run, report, bytes };
}

test('native profile redirects cannot expose or clean outside sessions through the primary root', (t) => {
  for (const [redirect, tail] of [
    ['profiles', ['default', 'sessions']],
    [path.join('profiles', 'default'), ['sessions']],
    [path.join('profiles', 'default', 'sessions'), []],
  ]) {
    const fixture = workspace(t);
    const outside = path.join(fixture.root, 'protected');
    const run = savedReport(path.join(outside, ...tail));
    const link = path.join(fixture.data, redirect);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(fixture.api('createRun()').error, 'UsageError');
    const catalog = fixture.cli(['runs']);
    assert.equal(catalog.status, 0, catalog.stderr);
    assert.deepEqual(JSON.parse(catalog.stdout).runs, [], redirect);
    assert.equal(fixture.api(`readRun(${JSON.stringify(run.id)})`).error, 'UsageError');
    assert.equal(fixture.cli(['show', run.id]).status, 2);
    assert.equal(fixture.cli(['diff', run.id, run.id]).status, 2);
    for (const args of [
      ['clean', run.id],
      ['clean', '--all'],
    ]) {
      const cleaned = fixture.cli(args);
      assert.equal(cleaned.status, 0, cleaned.stderr);
      assert.equal(JSON.parse(cleaned.stdout).count, 0);
    }
    assert.equal(fs.readFileSync(run.report, 'utf8'), run.bytes);
  }
});

test('private flags cannot expand explicit roots or select private data for default cleanup', (t) => {
  const fixture = workspace(t);
  const privateRun = savedReport(
    path.join(fixture.root, '.agentsEye', 'private'),
    'private-existing',
  );
  const explicit = path.join(fixture.root, 'explicit');
  for (const key of ['runsDir', 'testRunsDir', 'cwd']) {
    const options = { private: true, [key]: explicit };
    assert.equal(fixture.api(`createRun(${JSON.stringify(options)})`).error, 'UsageError', key);
    assert.equal(
      fixture.api(`cleanRuns(${JSON.stringify({ ...options, cleanAll: true })})`).error,
      'UsageError',
      key,
    );
  }
  assert.ok(!fs.existsSync(explicit));
  assert.deepEqual(fs.readdirSync(path.dirname(privateRun.directory)), ['private-existing']);

  const retained = fixture.api(`(async () => {
    const run = await createRun();
    await persistRun({ok: true, schemaVersion: '1.0', dom: null}, run);
    return run;
  })()`);
  assert.equal(fixture.api('cleanRuns({private: true, cleanAll: true})').error, 'UsageError');
  assert.ok(fs.existsSync(retained.report));
  assert.equal(fixture.api('cleanRuns({cleanAll: true})').count, 1);
  assert.equal(fs.readFileSync(privateRun.report, 'utf8'), privateRun.bytes);
});

test('cleanRuns({ cwd }) scopes cleanAll and cleanOlderThan to cwd without touching dataRoot or OS temp', (t) => {
  const fixture = workspace(t);
  const dataRun = fixture.api(`(async () => {
    const run = await createRun({ url: 'https://example.com' });
    await persistRun({ok: true, schemaVersion: '1.0', dom: null}, run);
    return run;
  })()`);
  const tempRun = fixture.api(`(async () => {
    const run = await createRun({ url: 'https://example.com', temp: true });
    await persistRun({ok: true, schemaVersion: '1.0', dom: null}, run);
    return run;
  })()`);
  const customCwd = path.join(fixture.root, 'scoped-cwd');
  const cwdRun1 = savedReport(path.join(customCwd, '.agentsEye', 'runs'), '2000-01-01T00-00-00-000Z-a');
  const cwdRun2 = savedReport(path.join(customCwd, '.agentsEye', 'runs'), '2000-01-01T00-00-00-000Z-b');

  assert.equal(
    fixture.api(`cleanRuns(${JSON.stringify({ cwd: customCwd, cleanOlderThan: 0, cleanRunIds: undefined })})`).count,
    2,
  );
  assert.ok(!fs.existsSync(cwdRun1.directory));
  assert.ok(!fs.existsSync(cwdRun2.directory));
  assert.ok(fs.existsSync(dataRun.report), 'dataRoot run must remain intact');
  assert.ok(fs.existsSync(tempRun.report), 'OS temp run must remain intact');

  const cwdRun3 = savedReport(path.join(customCwd, '.agentsEye', 'runs'), '2026-01-01T00-00-00-000Z-c');
  assert.equal(
    fixture.api(`cleanRuns(${JSON.stringify({ cwd: customCwd, cleanAll: true })})`).count,
    1,
  );
  assert.ok(!fs.existsSync(cwdRun3.directory));
  assert.ok(fs.existsSync(dataRun.report), 'dataRoot run must still remain intact after cleanAll');
  assert.ok(fs.existsSync(tempRun.report), 'OS temp run must still remain intact after cleanAll');
});

test('cleanup validates ages and conflicting modes before deleting and preserves no-op containers', (t) => {
  const fixture = workspace(t);
  const runs = path.join(fixture.root, 'explicit', 'runs');
  const run = savedReport(runs);
  for (const age of ['NaN', 'Infinity', '-Infinity', '-1', "'1h'"]) {
    assert.equal(
      fixture.api(`cleanRuns({runsDir: ${JSON.stringify(runs)}, cleanOlderThan: ${age}})`).error,
      'UsageError',
      age,
    );
    assert.equal(fs.readFileSync(run.report, 'utf8'), run.bytes);
  }
  for (const modes of [
    { cleanAll: true, cleanOlderThan: 0 },
    { cleanAll: true, cleanRunIds: [run.id] },
    { cleanOlderThan: 0, cleanRunIds: [run.id] },
  ]) {
    assert.equal(
      fixture.api(`cleanRuns(${JSON.stringify({ runsDir: runs, ...modes })})`).error,
      'UsageError',
    );
    assert.equal(fs.readFileSync(run.report, 'utf8'), run.bytes);
  }
  const empty = path.join(fixture.root, 'empty', 'runs');
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(fixture.api(`cleanRuns({runsDir: ${JSON.stringify(empty)}})`).count, 0);
  assert.ok(fs.existsSync(empty), 'A no-op must preserve even empty storage containers');
  assert.equal(fixture.cli(['clean']).status, 2);

  const dated = path.join(fixture.root, 'dated');
  const old = savedReport(dated, '2000-01-02T03-04-05-678Z-inspection-123456abcdef');
  const recent = savedReport(dated, '2999-01-02T03-04-05-678Z-inspection-123456abcdef');
  assert.equal(
    fixture.api(`cleanRuns({runsDir: ${JSON.stringify(dated)}, cleanOlderThan: 0})`).count,
    1,
  );
  assert.ok(!fs.existsSync(old.directory));
  assert.equal(fs.readFileSync(recent.report, 'utf8'), recent.bytes);
});

test('creation terminates with ENOENT when the filesystem root is unavailable', (t) => {
  const fixture = workspace(t);
  const result = fixture.api(
    `(async () => {
    fsp.realpath = async file => { throw Object.assign(new Error('Unavailable filesystem root'), {code: 'ENOENT', path: file}); };
    return createRun();
  })()`,
    2000,
  );
  assert.equal(result.code, 'ENOENT');
  assert.ok(!fs.existsSync(fixture.data));
});

test('cleanup exposes filesystem discovery and deletion failures instead of treating them as missing runs', (t) => {
  const fixture = workspace(t);
  const run = fixture.api(`(async () => {
    const run = await createRun();
    await persistRun({ok: true, schemaVersion: '1.0', dom: null}, run);
    return run;
  })()`);
  const sessions = path.dirname(run.directory);
  const profiles = path.join(fixture.data, 'profiles');
  for (const [method, denied, custom] of [
    ['lstat', profiles, false],
    ['realpath', profiles, false],
    ['readdir', profiles, false],
    ['lstat', sessions, true],
    ['realpath', sessions, true],
    ['readdir', sessions, true],
    ['lstat', run.directory, true],
    ['realpath', run.directory, true],
    ['rm', run.directory, true],
  ]) {
    const options = { cleanAll: true, ...(custom ? { runsDir: sessions } : {}) };
    const result = fixture.api(`(async () => {
      const original = fsp[${JSON.stringify(method)}];
      fsp[${JSON.stringify(method)}] = async (file, ...args) => {
        if (path.resolve(file) === ${JSON.stringify(denied)}) throw Object.assign(new Error('Fixture access denied'), {code: 'EACCES', path: file});
        return original(file, ...args);
      };
      return cleanRuns(${JSON.stringify(options)});
    })()`);
    assert.equal(result.ok, false, `${method}: ${denied}`);
    assert.equal(result.count, 0);
    assert.ok(result.failures?.some((failure) => failure.includes(denied)));
    assert.ok(fs.existsSync(run.report));
  }
  const absent = path.join(fixture.root, 'absent');
  assert.equal(
    fixture.api(`cleanRuns({runsDir: ${JSON.stringify(absent)}, cleanAll: true})`).ok,
    true,
  );
  const empty = path.join(fixture.root, 'empty-storage');
  fs.mkdirSync(empty);
  assert.equal(
    fixture.api(`cleanRuns({runsDir: ${JSON.stringify(empty)}, cleanRunIds: ['missing']})`).count,
    0,
  );
  assert.ok(fs.existsSync(empty), 'A cleanup that removes nothing must not prune its root');
});

test('AGENTSEYE_TEMP preserves temporary legacy precedence without migrating Git-contained reports', (t) => {
  const fixture = workspace(t);
  fs.mkdirSync(path.join(fixture.cwd, '.git'));
  const local = savedReport(
    path.join(fixture.cwd, '.agentsEye', 'runs'),
    'duplicate',
    'Workspace copy',
  );
  const temporary = savedReport(
    path.join(fixture.root, '.agentsEye', 'runs'),
    'duplicate',
    'Temporary copy',
  );
  fixture.env.AGENTSEYE_TEMP = '1';
  assert.equal(fixture.api("readRun('duplicate')").target.title, 'Temporary copy');
  const shown = fixture.cli(['show', 'duplicate', 'target.title']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).data, 'Temporary copy');
  delete fixture.env.AGENTSEYE_TEMP;
  assert.equal(fixture.api("readRun('duplicate', {temp: true})").target.title, 'Temporary copy');
  assert.equal(fixture.api("readRun('duplicate')").target.title, 'Workspace copy');
  assert.equal(fs.readFileSync(local.report, 'utf8'), local.bytes);
  assert.equal(fs.readFileSync(temporary.report, 'utf8'), temporary.bytes);
});

test('persisting a private run attaches metadata without writing JSON or DOM files', (t) => {
  const fixture = workspace(t);
  const result = fixture.api(`(async () => {
    const run = await createRun({private: true});
    const report = {ok: true, schemaVersion: '1.0', dom: {secret: 'private evidence'}};
    await persistRun(report, run);
    return {run, attached: report.run === run, files: fs.readdirSync(run.directory)};
  })()`);
  assert.equal(result.attached, true);
  assert.deepEqual(result.files, []);
  assert.ok(!fs.existsSync(result.run.report));
  assert.ok(!fs.existsSync(result.run.dom));
  assert.equal(fixture.api(`readRun(${JSON.stringify(result.run.id)})`).error, 'UsageError');
});

test('native data-root redirects are rejected without rejecting ordinary ancestor aliases or custom roots', (t) => {
  const fixture = workspace(t);
  const outside = path.join(fixture.root, 'protected');
  const protectedRun = savedReport(path.join(outside, 'profiles', 'default', 'sessions'));
  fs.symlinkSync(outside, fixture.data, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fixture.api('createRun()').error, 'UsageError');
  const catalog = fixture.cli(['runs']);
  assert.equal(catalog.status, 0, catalog.stderr);
  assert.deepEqual(JSON.parse(catalog.stdout).runs, []);
  assert.equal(fixture.api('cleanRuns({cleanAll: true})').count, 0);
  assert.equal(fs.readFileSync(protectedRun.report, 'utf8'), protectedRun.bytes);

  const parent = path.join(fixture.root, 'ordinary-parent');
  const alias = path.join(fixture.root, 'parent-alias');
  fs.mkdirSync(parent);
  fs.symlinkSync(parent, alias, process.platform === 'win32' ? 'junction' : 'dir');
  fixture.env.AGENTSEYE_DATA_DIR = path.join(alias, 'agentsEye');
  const ordinary = fixture.api('createRun()');
  assert.ok(ordinary.id);
  assert.ok(fs.existsSync(ordinary.directory));

  fs.mkdirSync(path.join(fixture.cwd, '.git'));
  for (const options of [
    { runsDir: path.join(fixture.cwd, 'custom-runs') },
    { testRunsDir: path.join(fixture.cwd, 'test-runs') },
    { cwd: fixture.cwd },
  ]) {
    const result = fixture.api(`(async () => {
      const options = ${JSON.stringify(options)};
      const run = await createRun(options);
      await persistRun({ok: true, schemaVersion: '1.0', dom: null}, run);
      return {run, saved: await readRun(run.id, options)};
    })()`);
    assert.equal(result.saved?.run.id, result.run?.id);
    assert.ok(result.run?.id, 'Explicit legacy/custom storage remains supported inside Git');
  }
});

test('a redirected primary cannot change duplicate report precedence in legitimate profiles', (t) => {
  const fixture = workspace(t);
  const profiles = path.join(fixture.data, 'profiles');
  const first = savedReport(path.join(profiles, 'first', 'sessions'), 'duplicate', 'First profile');
  const second = savedReport(
    path.join(profiles, 'second', 'sessions'),
    'duplicate',
    'Second profile',
  );
  const before = fixture.api("readRun('duplicate')").target.title;
  const target = before === 'First profile' ? second : first;
  fs.symlinkSync(
    path.dirname(path.dirname(target.directory)),
    path.join(profiles, 'default'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal(fixture.api("readRun('duplicate')").target.title, before);
  assert.equal(fs.readFileSync(first.report, 'utf8'), first.bytes);
  assert.equal(fs.readFileSync(second.report, 'utf8'), second.bytes);
});
