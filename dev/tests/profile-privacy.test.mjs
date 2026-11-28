import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { findBrowser, launchBrowser, parseArgs, connectCdp, attachToCdp } from '../../dist/agentsEye.mjs';

const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-profile-privacy-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'project-a');
  const otherCwd = path.join(root, 'project-b');
  for (const directory of [home, cwd, otherCwd]) fs.mkdirSync(directory);
  const env = {
    ...process.env,
    HOME: home, USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TEMP: root, TMP: root, TMPDIR: root,
  };
  delete env.AGENTSEYE_DATA_DIR;
  delete env.AGENTSEYE_TEMP;
  const dataDirectory = process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA, 'agentsEye')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'agentsEye')
      : path.join(env.XDG_DATA_HOME, 'agentsEye');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = (args, directory = cwd) => spawnSync(process.execPath, [bundle, ...args], {
    cwd: directory, env, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  const save = (options, report = { ok: true, schemaVersion: '1.0', dom: { note: 'Saved evidence' } }) => {
    const code = `import {createRun, persistRun} from ${JSON.stringify(pathToFileURL(bundle).href)};
      const run = await createRun(${JSON.stringify(options)});
      await persistRun(${JSON.stringify(report)}, run);
      console.log(JSON.stringify(run));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd, env, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const inspect = (args, directory = cwd) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd: directory, env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  return { root, home, cwd, otherCwd, env, dataDirectory, cli, inspect, save };
}

async function liveWorkspace(t, handler) {
  let browser;
  try { browser = findBrowser(process.env.AGENTSEYE_BROWSER); }
  catch { t.skip('No installed Chromium browser'); return null; }
  const fixture = workspace(t);
  // Chromium's Windows sandbox needs the real user environment, not a fabricated home.
  if (process.platform === 'win32') {
    fixture.env.LOCALAPPDATA = process.env.LOCALAPPDATA;
    fixture.env.USERPROFILE = process.env.USERPROFILE;
    fixture.env.HOME = process.env.HOME;
    fixture.env.AGENTSEYE_DATA_DIR = fixture.dataDirectory;
  }
  const server = http.createServer(handler ?? ((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>Private evidence</title><h1>Page inspection</h1>');
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { ...fixture, browser, url: `http://127.0.0.1:${server.address().port}/` };
}

function personalDirectory(fixture) {
  const edge = /edge|msedge/i.test(fixture.browser);
  const brave = /brave/i.test(fixture.browser);
  const chromium = /chromium/i.test(fixture.browser);
  if (process.platform === 'win32') {
    fixture.env.LOCALAPPDATA = path.join(fixture.home, 'AppData', 'Local');
    return path.join(fixture.env.LOCALAPPDATA, ...(edge ? ['Microsoft', 'Edge'] : brave ? ['BraveSoftware', 'Brave-Browser'] : chromium ? ['Chromium'] : ['Google', 'Chrome']), 'User Data');
  }
  if (process.platform === 'darwin') {
    return path.join(fixture.home, 'Library', 'Application Support', edge ? 'Microsoft Edge' : brave ? 'BraveSoftware/Brave-Browser' : chromium ? 'Chromium' : 'Google/Chrome');
  }
  return path.join(fixture.env.XDG_CONFIG_HOME, edge ? 'microsoft-edge' : brave ? 'BraveSoftware/Brave-Browser' : chromium ? 'chromium' : 'google-chrome');
}

async function consentEndpoint(t, rawEndpoint, delayTargetMs = 0) {
  const endpoint = new URL(rawEndpoint);
  let httpRequests = 0;
  let receivedAllocation;
  const allocated = new Promise(resolve => { receivedAllocation = resolve; });
  const sockets = new Set();
  const timers = new Set();
  const server = http.createServer((_req, res) => { httpRequests++; res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(Number(endpoint.port), '127.0.0.1');
    sockets.add(socket); sockets.add(upstream);
    upstream.once('end', () => socket.end());
    upstream.once('close', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
    for (const connection of [socket, upstream]) connection.on('error', () => { socket.destroy(); upstream.destroy(); });
    upstream.once('connect', () => {
      const headers = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (delayTargetMs && req.rawHeaders[i].toLowerCase() === 'sec-websocket-extensions') continue;
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      if (!delayTargetMs) { upstream.pipe(socket); return; }
      let buffer = Buffer.alloc(0), handshake = true;
      upstream.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (handshake) {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) return;
          socket.write(buffer.subarray(0, end + 4));
          buffer = buffer.subarray(end + 4); handshake = false;
        }
        while (buffer.length >= 2) {
          const size = buffer[1] & 127;
          const headerSize = size < 126 ? 2 : size === 126 ? 4 : 10;
          if (buffer.length < headerSize) return;
          const length = size < 126 ? size : size === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
          if (buffer.length < headerSize + length) return;
          const frame = buffer.subarray(0, headerSize + length);
          buffer = buffer.subarray(frame.length);
          let message;
          try { if ((frame[0] & 15) === 1) message = JSON.parse(frame.subarray(headerSize).toString()); }
          catch { /* Forward non-JSON frames unchanged. */ }
          if (message?.result?.targetId) {
            receivedAllocation(message.result.targetId);
            const timer = setTimeout(() => { timers.delete(timer); if (!socket.destroyed) socket.write(frame); }, delayTargetMs);
            timers.add(timer);
          } else socket.write(frame);
        }
      });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return {
    port: server.address().port, path: endpoint.pathname, httpRequests: () => httpRequests,
    allocated,
    disconnect: () => { for (const socket of sockets) socket.destroy(); },
  };
}

test('runs exposes one user-level storage location across projects without creating artifacts', t => {
  const fixture = workspace(t);
  for (const cwd of [fixture.cwd, fixture.otherCwd]) {
    const result = fixture.cli(['runs'], cwd);
    assert.equal(result.status, 0, result.stderr);
    const catalog = JSON.parse(result.stdout);
    assert.equal(catalog.directory, fixture.dataDirectory);
    assert.equal(catalog.profilesDirectory, path.join(fixture.dataDirectory, 'profiles'));
    assert.deepEqual(catalog.runs, []);
    assert.ok(!fs.existsSync(path.join(cwd, '.agentsEye')));
  }
  assert.ok(!fs.existsSync(fixture.dataDirectory), 'Listing must not allocate browser or report data');
});

test('saved reports have profile-separated dated identities and can be queried from another project', t => {
  const fixture = workspace(t);
  const first = fixture.save({ profileId: 'managed-first', url: 'https://dev.example.test/account?token=do-not-name-me' });
  const second = fixture.save({ profileId: 'managed-second', url: 'https://dev.example.test/other' });
  for (const [run, profileId] of [[first, 'managed-first'], [second, 'managed-second']]) {
    assert.equal(run.profileId, profileId);
    assert.equal(run.sessionId, run.id);
    assert.equal(run.retention, 'retained');
    assert.match(run.id, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-dev-example-test-[a-f0-9]{12}$/);
    assert.ok(!run.id.includes('account') && !run.id.includes('token'));
    assert.equal(run.directory, path.join(fixture.dataDirectory, 'profiles', profileId, 'sessions', run.id));
    assert.ok(fs.existsSync(run.report) && fs.existsSync(run.dom));
    const shown = fixture.cli(['show', run.id, 'run.profileId'], fixture.otherCwd);
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(JSON.parse(shown.stdout).data, profileId);
  }
  assert.notEqual(first.id, second.id);
  assert.ok(!fs.existsSync(path.join(fixture.cwd, '.agentsEye')));
});

test('public cleanup rejects all invalid IDs before removing any saved data', t => {
  const fixture = workspace(t);
  const run = fixture.save({ profileId: 'managed-protected' });
  const sessions = path.dirname(run.directory);
  const protectedDirectory = path.join(path.dirname(sessions), 'protected');
  fs.mkdirSync(protectedDirectory);
  fs.writeFileSync(path.join(protectedDirectory, 'keep.txt'), 'User-owned data');
  const code = `import {cleanRuns} from ${JSON.stringify(pathToFileURL(bundle).href)};
    try {
      const result = await cleanRuns(${JSON.stringify({ runsDir: sessions, cleanRunIds: [run.id, '../protected'] })});
      console.log(JSON.stringify(result));
    } catch (error) { console.log(JSON.stringify({error: error.name, exitCode: error.exitCode})); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: fixture.env, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { error: 'UsageError', exitCode: 2 });
  assert.ok(fs.existsSync(run.report), 'A valid earlier ID must survive rejected cleanup');
  assert.equal(fs.readFileSync(path.join(protectedDirectory, 'keep.txt'), 'utf8'), 'User-owned data');
});

test('run catalog, offline diff and cleanup span profiles without deleting browser profiles', t => {
  const fixture = workspace(t);
  const first = fixture.save({ profileId: 'managed-first' });
  const second = fixture.save({ profileId: 'managed-second' });
  const browserDirectory = path.join(fixture.dataDirectory, 'profiles', 'managed-first', 'browser');
  fs.mkdirSync(browserDirectory);
  fs.writeFileSync(path.join(browserDirectory, 'keep.txt'), 'Persistent browser state');

  const catalog = fixture.cli(['runs'], fixture.otherCwd);
  assert.equal(catalog.status, 0, catalog.stderr);
  assert.deepEqual(new Set(JSON.parse(catalog.stdout).runs.map(run => run.id)), new Set([first.id, second.id]));
  const diff = fixture.cli(['diff', first.id, second.id], fixture.otherCwd);
  assert.equal(diff.status, 0, diff.stderr);
  assert.equal(JSON.parse(diff.stdout).before, first.id);
  assert.equal(JSON.parse(diff.stdout).after, second.id);

  const clean = fixture.cli(['clean', first.id], fixture.otherCwd);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).count, 1);
  assert.equal(fixture.cli(['show', first.id], fixture.otherCwd).status, 2);
  assert.equal(fixture.cli(['show', second.id], fixture.otherCwd).status, 0);
  const all = fixture.cli(['clean', '--all'], fixture.otherCwd);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).count, 1);
  assert.equal(fs.readFileSync(path.join(browserDirectory, 'keep.txt'), 'utf8'), 'Persistent browser state');
});

test('new storage refuses Git-contained data before creating report directories', t => {
  const fixture = workspace(t);
  fs.mkdirSync(path.join(fixture.cwd, '.git'));
  const directory = path.join(fixture.cwd, 'collected');
  const code = `import {createRun} from ${JSON.stringify(pathToFileURL(bundle).href)};
    try { console.log(JSON.stringify(await createRun())); }
    catch (error) { console.log(JSON.stringify({error: error.name, exitCode: error.exitCode})); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: { ...fixture.env, AGENTSEYE_DATA_DIR: directory },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { error: 'UsageError', exitCode: 2 });
  assert.ok(!fs.existsSync(directory));
});

test('OS-default and temp roots tolerate ancestor .git above standard root, write top-level .gitignore, and reject .git inside root', t => {
  const fixture = workspace(t);
  const gitHome = path.join(fixture.root, 'git-home');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.mkdirSync(path.join(gitHome, '.git'));
  const localAppData = path.join(gitHome, 'AppData', 'Local');
  const xdgDataHome = path.join(gitHome, '.local', 'share');
  const tempRoot = path.join(gitHome, 'tmp');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(xdgDataHome, { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  const env = {
    ...fixture.env,
    LOCALAPPDATA: localAppData,
    XDG_DATA_HOME: xdgDataHome,
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
  };
  delete env.AGENTSEYE_DATA_DIR;

  const code = `import {createRun} from ${JSON.stringify(pathToFileURL(bundle).href)};
    const defRun = await createRun({ url: 'https://example.com' });
    const tempRun = await createRun({ url: 'https://example.com', temp: true });
    console.log(JSON.stringify({ defDir: defRun.directory, tempDir: tempRun.directory }));`;
  const okRes = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  const parsed = JSON.parse(okRes.stdout);
  const defaultBase = path.join(
    process.platform === 'win32'
      ? localAppData
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : xdgDataHome,
    'agentsEye',
  );
  if (process.platform !== 'darwin') {
    assert.equal(fs.readFileSync(path.join(defaultBase, '.gitignore'), 'utf8'), '*\n');
    assert.ok(!fs.existsSync(path.join(path.dirname(parsed.defDir), '.gitignore')));
  }
  const tmpBase = path.join(tempRoot, '.agentsEye');
  assert.equal(fs.readFileSync(path.join(tmpBase, '.gitignore'), 'utf8'), '*\n');
  assert.ok(!fs.existsSync(path.join(path.dirname(parsed.tempDir), '.gitignore')));

  // .git inside temp root itself must still fail, without suggesting AGENTSEYE_DATA_DIR
  const innerGit = path.join(tmpBase, '.git');
  fs.mkdirSync(innerGit, { recursive: true });
  const failCode = `import {createRun} from ${JSON.stringify(pathToFileURL(bundle).href)};
    try { await createRun({ temp: true }); }
    catch (error) { console.log(JSON.stringify({ name: error.name, message: error.message })); }`;
  const failRes = spawnSync(process.execPath, ['--input-type=module', '-e', failCode], {
    cwd: fixture.cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(failRes.status, 0, failRes.stderr);
  const errObj = JSON.parse(failRes.stdout);
  assert.equal(errObj.name, 'UsageError');
  assert.ok(errObj.message.includes('.git'), errObj.message);
  assert.ok(!errObj.message.includes('AGENTSEYE_DATA_DIR'), errObj.message);
});

test('new profile folders cannot redirect writes through a junction or symlink', t => {
  const fixture = workspace(t);
  const outside = path.join(fixture.root, 'protected');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'Existing data');
  fs.mkdirSync(fixture.dataDirectory, { recursive: true });
  fs.symlinkSync(outside, path.join(fixture.dataDirectory, 'profiles'), process.platform === 'win32' ? 'junction' : 'dir');
  const code = `import {createRun} from ${JSON.stringify(pathToFileURL(bundle).href)};
    try { console.log(JSON.stringify(await createRun())); }
    catch (error) { console.log(JSON.stringify({error: error.name, exitCode: error.exitCode})); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: fixture.env, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { error: 'UsageError', exitCode: 2 });
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
});

test('private startup failures remove their temporary data without touching retained or legacy reports', t => {
  const fixture = workspace(t);
  const retained = fixture.save({ profileId: 'managed-retained' });
  const legacy = path.join(fixture.cwd, '.agentsEye', 'runs', 'legacy-retained');
  fs.mkdirSync(legacy, { recursive: true });
  const legacyBytes = JSON.stringify({ ok: true, schemaVersion: '1.0', run: { id: 'legacy-retained' }, note: 'Existing report' });
  fs.writeFileSync(path.join(legacy, 'report.json'), legacyBytes);
  const result = fixture.cli([
    'http://127.0.0.1:9/', '--private', '--quiet',
    '--browser', path.join(fixture.root, 'missing-browser.exe'),
  ]);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.run.retention, 'private');
  assert.equal(report.run.isTemp, true);
  assert.ok(report.run.temporaryDirectory);
  assert.ok(!fs.existsSync(report.run.temporaryDirectory));
  assert.equal(fixture.cli(['show', report.run.id]).status, 2);
  assert.equal(fixture.cli(['show', retained.id]).status, 0);
  assert.equal(fs.readFileSync(path.join(legacy, 'report.json'), 'utf8'), legacyBytes);
});

test('private CLI rejects persistent exports and never swallows mode flags as filenames', t => {
  const fixture = workspace(t);
  for (const args of [
    ['--private', '--out', 'report.json'],
    ['--incognito', '--screenshot', 'shot.png'],
    ['--out', '--private'], ['--screenshot', '--private'],
  ]) {
    const result = fixture.cli([
      'http://127.0.0.1:9/', '--browser', path.join(fixture.root, 'missing-browser.exe'), ...args,
    ]);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.match(result.stderr, /private|incognito|expects.*path/i);
  }
  assert.deepEqual(fs.readdirSync(fixture.cwd), []);
  assert.ok(!fs.existsSync(fixture.dataDirectory));
});

test('browser startup arguments cannot override profile or process ownership through CLI or direct API', t => {
  const fixture = workspace(t);
  const browser = path.join(fixture.root, 'must-not-launch.exe');
  const disallowed = [
    '--remote-debugging-port=9222', '--remote-debugging-pipe', '--remote-debugging-io-pipes=3,4',
    '--profile-directory=Default', '--type=renderer', '--headless=old', '--incognito', '--guest',
    '--user-data-dir=outside', '-user-data-dir=outside', '/user-data-dir=outside',
    'https://example.com/', '', '--safe\0invalid',
  ];
  for (const value of disallowed.filter(value => !value.includes('\0'))) {
    const result = fixture.cli(['http://127.0.0.1:9/', '--browser', browser, `--browser-arg=${value}`]);
    assert.equal(result.status, 2, `${JSON.stringify(value)}: ${result.stderr}`);
    assert.match(result.stderr, /browser argument/i);
  }
  const code = `import {launchBrowser} from ${JSON.stringify(pathToFileURL(bundle).href)};
    const failures = [];
    for (const extraBrowserArgs of ${JSON.stringify([...disallowed.map(value => [value]), 'not-an-array', [null], [{}]])}) {
      try { await launchBrowser({url:'http://127.0.0.1:9/',browser:${JSON.stringify(browser)},extraBrowserArgs}); failures.push(null); }
      catch (error) { failures.push({name:error.name,exitCode:error.exitCode,message:error.message}); }
    }
    console.log(JSON.stringify(failures));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: fixture.env, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  for (const failure of JSON.parse(result.stdout)) {
    assert.equal(failure?.name, 'UsageError', JSON.stringify(failure));
    assert.equal(failure.exitCode, 2);
    assert.match(failure.message, /browser argument/i);
  }
  assert.deepEqual(fs.readdirSync(fixture.cwd), []);
  assert.ok(!fs.existsSync(fixture.dataDirectory));
  assert.deepEqual(fs.readdirSync(fixture.root).filter(name => name.startsWith('agentsEye-')), []);
});

test('successful private inspection leaves no saved report, screenshot or temporary browser profile', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t);
  if (!fixture) return;
  const result = await fixture.inspect([
    fixture.url, '--browser', fixture.browser, '--incognito', '--quiet',
    '--wait-ms', '0', '--no-network-idle', '--no-max-output',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.run.retention, 'private');
  assert.ok(!fs.existsSync(report.run.temporaryDirectory));
  assert.ok(!fs.existsSync(report.run.report));
  assert.deepEqual(fs.readdirSync(fixture.root).filter(name => name.startsWith('agentsEye-')), []);
  assert.deepEqual(JSON.parse(fixture.cli(['runs']).stdout).runs, []);
  assert.ok(!fs.existsSync(fixture.dataDirectory));
});

test('managed inspections retain a separate browser profile and reports across projects', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t, (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.url === '/set'
      ? '<!doctype html><h1>Store login state</h1><script>localStorage.setItem("profile-test", "remembered"); document.cookie="profile-test=remembered;Max-Age=3600;Path=/"; document.title="State stored";</script>'
      : '<!doctype html><h1>Read login state</h1><script>document.title=localStorage.getItem("profile-test")+" "+document.cookie.includes("profile-test=remembered");</script>');
  });
  if (!fixture) return;
  const inspect = (pathname, cwd) => fixture.inspect([
    new URL(pathname, fixture.url).href, '--browser', fixture.browser, '--managed', '--quiet',
    '--wait-ms', '0', '--no-network-idle', '--no-max-output', '--full',
  ], cwd);
  const first = await inspect('/set', fixture.cwd);
  assert.equal(first.status, 0, first.stderr);
  const before = JSON.parse(first.stdout);
  assert.equal(before.run.browserMode, 'managed');
  assert.ok(before.run.profileId.startsWith('managed-'));
  assert.equal(before.run.retention, 'retained');
  assert.ok(fs.existsSync(before.run.report) && fs.existsSync(before.run.dom));
  assert.ok(fs.existsSync(before.screenshots[0].path), 'Internal screenshots follow relocated storage');
  assert.equal(before.environment.profileDirectory, path.join(fixture.dataDirectory, 'profiles', before.run.profileId, 'browser'));
  const second = await inspect('/read', fixture.otherCwd);
  assert.equal(second.status, 0, second.stderr);
  const after = JSON.parse(second.stdout);
  assert.equal(after.target.title, 'remembered true');
  assert.equal(after.run.profileId, before.run.profileId);
  assert.notEqual(after.run.id, before.run.id);
  assert.equal(fixture.cli(['show', before.run.id], fixture.otherCwd).status, 0);
  assert.ok(!fs.existsSync(path.join(fixture.cwd, '.agentsEye')));
});

test('default inspection reuses authorized native profile state without inspecting or changing existing tabs', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t, (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.url === '/sentinel'
      ? '<!doctype html><title>Untouched existing tab</title><h1 id="sentinel">Personal tab</h1><script>localStorage.setItem("native-state","signed-in"); sessionStorage.setItem("tab-state","existing"); document.cookie="native-state=signed-in;Path=/";</script>'
      : '<!doctype html><h1>Owned inspection</h1><script>document.title=localStorage.getItem("native-state")+" "+document.cookie.includes("native-state=signed-in")+" "+sessionStorage.getItem("tab-state");</script>');
  });
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const { targetId } = await control.send('Target.createTarget', { url: 'about:blank', background: true });
  const { sessionId } = await control.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => control.send(method, params, { sessionId });
  await send('Page.enable');
  const loaded = new Promise(resolve => {
    const off = control.on('Page.loadEventFired', (_params, eventSession) => { if (eventSession === sessionId) { off(); resolve(); } });
  });
  await send('Page.navigate', { url: new URL('/sentinel', fixture.url).href });
  await loaded;
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const native = await consentEndpoint(t, ownedBrowser.endpoint);
  const directory = personalDirectory(fixture);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), `${native.port}\n${native.path}`);
  const result = await fixture.inspect([
    fixture.url, '--browser', fixture.browser, '--quiet', '--no-network-idle', '--wait-ms', '0', '--no-max-output', '--full',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.run.browserMode, 'personal');
  assert.ok(report.run.profileId.startsWith('personal-'));
  assert.equal(report.target.title, 'signed-in true null', 'New tabs share profile state, not another tab\'s sessionStorage');
  assert.equal(native.httpRequests(), 0, 'Native consent access must use the browser WebSocket, not /json discovery');
  assert.deepEqual(new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId)), before);
  const unchanged = await send('Runtime.evaluate', { expression: 'JSON.stringify({title:document.title,url:location.pathname,ref:document.querySelector("#sentinel").getAttribute("data-agentseye-ref"),tab:sessionStorage.getItem("tab-state")})', returnByValue: true });
  assert.deepEqual(JSON.parse(unchanged.result.value), { title: 'Untouched existing tab', url: '/sentinel', ref: null, tab: 'existing' });
  assert.ok(fs.existsSync(path.join(directory, 'DevToolsActivePort')));
  assert.ok(!fs.readdirSync(path.join(fixture.dataDirectory, 'profiles')).some(name => name.startsWith('managed-')));
});

test('private explicit CDP inspects an empty owned context and leaves the attached browser running', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t, (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>${req.headers.cookie || 'private-no-login'}</title><h1>Private CDP</h1>`);
  });
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  await control.send('Storage.setCookies', { cookies: [{ name: 'personal-login', value: 'keep-me', url: fixture.url }] });
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const result = await fixture.inspect([
    fixture.url, '--private', '--cdp', ownedBrowser.endpoint,
    '--browser', path.join(fixture.root, 'must-not-launch.exe'),
    '--wait-ms', '0', '--no-network-idle', '--quiet', '--full', '--no-max-output',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.target.title, 'private-no-login');
  assert.equal(report.environment.browserMode, 'private');
  assert.equal(report.environment.executable, null);
  assert.deepEqual(report.screenshots, []);
  assert.ok(!fs.existsSync(report.run.temporaryDirectory));
  assert.deepEqual(new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId)), before);
  assert.ok((await control.send('Storage.getCookies')).cookies.some(cookie => cookie.name === 'personal-login' && cookie.value === 'keep-me'));
});

test('catchable interruption settles private work and removes only its owned profile and data', { timeout: 45000 }, async t => {
  let reached;
  const navigated = new Promise(resolve => { reached = resolve; });
  const fixture = await liveWorkspace(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Interrupt private inspection</title><h1>Waiting</h1>');
    reached();
  });
  if (!fixture) return;
  const retained = fixture.save({ profileId: 'retained-through-interrupt' });
  const args = [fixture.url, '--private', '--browser', fixture.browser, '--quiet', '--wait-ms', '60000', '--no-network-idle'];
  // Windows cannot gracefully deliver SIGTERM with child.kill(); emit the real Node signal event through the public main entrypoint.
  const code = `import {main} from ${JSON.stringify(pathToFileURL(bundle).href)};
    process.stdin.once('data', () => process.emit('SIGTERM'));
    await main(${JSON.stringify(args)});
    process.stdin.destroy();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: fixture.env, windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { stderr += chunk; });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', status => resolve(status));
  });
  await navigated;
  if (process.platform === 'win32') child.stdin.write('interrupt');
  else child.kill('SIGTERM');
  assert.equal(await completed, 143, stderr);
  const privateRoot = path.join(fixture.root, '.agentsEye', 'private');
  assert.deepEqual(fs.existsSync(privateRoot) ? fs.readdirSync(privateRoot) : [], []);
  assert.deepEqual(fs.readdirSync(fixture.root).filter(name => name.startsWith('agentsEye-')), []);
  assert.equal(fixture.cli(['show', retained.id]).status, 0);
});

test('interruption during CDP acquisition cancels promptly and purges private allocation', { timeout: 25000 }, async t => {
  const fixture = workspace(t);
  let reached;
  const connecting = new Promise(resolve => { reached = resolve; });
  const sockets = new Set();
  const server = http.createServer();
  server.on('upgrade', (_req, socket) => { sockets.add(socket); reached(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  const args = ['http://127.0.0.1:9/', '--private', '--quiet', '--timeout', '30000', '--cdp', `ws://127.0.0.1:${server.address().port}/devtools/browser/stalled`];
  const code = `import {main} from ${JSON.stringify(pathToFileURL(bundle).href)};
    process.stdin.once('data', () => process.emit('SIGINT'));
    await main(${JSON.stringify(args)});
    process.stdin.destroy();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: fixture.cwd, env: fixture.env, windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  child.stdout.resume(); child.stderr.resume();
  const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', status => resolve(status)); });
  await connecting;
  const started = Date.now();
  if (process.platform === 'win32') child.stdin.write('interrupt');
  else child.kill('SIGINT');
  assert.equal(await done, 130);
  assert.ok(Date.now() - started < 3000, 'A stalled approval/connection must not delay cancellation until the timeout');
  const privateRoot = path.join(fixture.root, '.agentsEye', 'private');
  assert.deepEqual(fs.existsSync(privateRoot) ? fs.readdirSync(privateRoot) : [], []);
  assert.ok(!fs.existsSync(fixture.dataDirectory));
});

test('shared-profile cleanup closes owned popups but preserves unrelated tabs and download policy', { timeout: 45000 }, async t => {
  let control, unrelatedTarget;
  const fixture = await liveWorkspace(t, async (req, res) => {
    if (req.url === '/user-tab') {
      ({ targetId: unrelatedTarget } = await control.send('Target.createTarget', {
        url: new URL('/unrelated', fixture.url).href, background: true,
      }));
      res.end('created'); return;
    }
    if (req.url === '/download') {
      res.setHeader('Content-Disposition', 'attachment; filename="preserved.txt"');
      res.end('Existing download policy'); return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.url === '/'
      ? '<!doctype html><title>Owned popup action</title><button type="button" id="toggle" onclick="window.open(\'/owned-popup\');fetch(\'/user-tab\').then(()=>document.querySelector(\'#done\').hidden=false)">Disclosure</button><p id="done" hidden>Ready</p>'
      : '<!doctype html><title>Other tab</title><h1>User tab</h1>');
  });
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const { targetId: sentinel } = await control.send('Target.createTarget', { url: new URL('/sentinel', fixture.url).href, background: true });
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const downloads = path.join(fixture.root, 'downloads');
  fs.mkdirSync(downloads);
  await control.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  const native = await consentEndpoint(t, ownedBrowser.endpoint);
  const directory = personalDirectory(fixture);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), `${native.port}\n${native.path}`);
  const result = await fixture.inspect([
    fixture.url, '--browser', fixture.browser, '--quiet', '--click', '#toggle', '--wait-after', '#done',
    '--wait-ms', '0', '--no-network-idle', '--timeout', '5000', '--no-max-output', '--full',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).interactions.actions[0].status, 'performed', JSON.stringify(JSON.parse(result.stdout).interactions.actions[0]));
  assert.ok(unrelatedTarget);
  assert.deepEqual(new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId)), new Set([...before, unrelatedTarget]));
  assert.ok(before.has(sentinel));
  const downloaded = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('Shared inspection changed the existing download policy')); }, 5000);
    const off = control.on('Browser.downloadProgress', info => {
      if (info.state === 'completed') { clearTimeout(timer); off(); resolve(); }
    });
  });
  await control.send('Target.createTarget', { url: new URL('/download', fixture.url).href, background: true });
  await downloaded;
  assert.equal(fs.readFileSync(path.join(downloads, 'preserved.txt'), 'utf8'), 'Existing download policy');
});

test('timed-out shared target allocation closes its late-owned tab without guessing from existing tabs', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t);
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const delayed = await consentEndpoint(t, ownedBrowser.endpoint, 700);
  await assert.rejects(
    attachToCdp(`ws://127.0.0.1:${delayed.port}${delayed.path}`, { sharedProfile: true, timeoutMs: 200 }),
    error => error.code === 'CDP_TIMEOUT',
  );
  assert.deepEqual(new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId)), before);
});

test('a missing allocation reply exposes incomplete cleanup without closing unproven tabs', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t);
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const delayed = await consentEndpoint(t, ownedBrowser.endpoint, 5000);
  await assert.rejects(
    attachToCdp(`ws://127.0.0.1:${delayed.port}${delayed.path}`, { sharedProfile: true, timeoutMs: 200 }),
    error => error.code === 'BROWSER_CLEANUP_FAILED' && /owned target allocation.*reply/i.test(error.message),
  );
  const after = (await control.send('Target.getTargets')).targetInfos;
  assert.ok([...before].every(id => after.some(target => target.targetId === id)));
  const orphans = after.filter(target => !before.has(target.targetId) && target.type === 'page');
  assert.equal(orphans.length, 1, 'Without its returned ID, the tool must not guess which tab to close');
  await control.send('Target.closeTarget', { targetId: orphans[0].targetId });
});

test('interruption during personal acquisition still exposes uncertain owned-tab cleanup', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t);
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const native = await consentEndpoint(t, ownedBrowser.endpoint, 5000);
  const directory = personalDirectory(fixture);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), `${native.port}\n${native.path}`);
  const args = [fixture.url, '--browser', fixture.browser, '--quiet', '--timeout', '30000'];
  const code = `import {main} from ${JSON.stringify(pathToFileURL(bundle).href)};
    process.stdin.once('data', () => process.emit('SIGINT'));
    await main(${JSON.stringify(args)});
    process.stdin.destroy();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fixture.cwd, env: fixture.env, windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', status => resolve(status)); });
  const ownedTarget = await Promise.race([
    native.allocated,
    done.then(status => { throw new Error(`Acquisition exited before allocation (${status}): ${stderr}`); }),
  ]);
  if (process.platform === 'win32') child.stdin.write('interrupt');
  else child.kill('SIGINT');
  assert.equal(await done, 130, stderr);
  assert.match(stderr, /Cleanup incomplete:.*owned target allocation.*reply/i);
  const after = (await control.send('Target.getTargets')).targetInfos;
  assert.ok([...before].every(id => after.some(target => target.targetId === id)));
  assert.ok(after.some(target => target.targetId === ownedTarget));
  assert.ok(!fs.existsSync(fixture.dataDirectory), 'Interrupted acquisition must not silently launch a managed fallback');
  await control.send('Target.closeTarget', { targetId: ownedTarget });
});

test('managed reuse cannot hide uncertain allocation by launching a replacement browser', { timeout: 45000 }, async t => {
  const fixture = await liveWorkspace(t);
  if (!fixture) return;
  const args = [fixture.url, '--browser', fixture.browser, '--managed', '--quiet', '--wait-ms', '0', '--no-network-idle', '--full', '--no-max-output'];
  const initial = await fixture.inspect(args);
  assert.equal(initial.status, 0, initial.stderr);
  const profileDirectory = JSON.parse(initial.stdout).environment.profileDirectory;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  const native = await consentEndpoint(t, ownedBrowser.endpoint, 5000);
  const endpointFile = path.join(profileDirectory, 'DevToolsActivePort');
  const endpointBytes = `${native.port}\n${native.path}`;
  fs.writeFileSync(endpointFile, endpointBytes);
  const result = await fixture.inspect([...args, '--timeout', '200']);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'BROWSER_CLEANUP_FAILED');
  assert.match(result.stderr, /owned target allocation.*reply/i);
  assert.equal(fs.readFileSync(endpointFile, 'utf8'), endpointBytes, 'Incomplete cleanup must not silently replace the managed endpoint');
  assert.ok(!fs.existsSync(path.join(path.dirname(profileDirectory), 'inspection.lock')));
  const after = (await control.send('Target.getTargets')).targetInfos;
  assert.ok([...before].every(id => after.some(target => target.targetId === id)));
  const ownedTarget = await native.allocated;
  assert.ok(after.some(target => target.targetId === ownedTarget));
  await control.send('Target.closeTarget', { targetId: ownedTarget });
});

test('lost shared-browser cleanup reports the owned target instead of hiding failure or killing the browser', { timeout: 45000 }, async t => {
  let native;
  const fixture = await liveWorkspace(t, (req, res) => {
    if (req.url === '/disconnect') {
      native.disconnect(); res.end('disconnected'); return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Lost CDP cleanup</title><h1>Owned tab</h1><script>setTimeout(()=>fetch("/disconnect"),100)</script>');
  });
  if (!fixture) return;
  const ownedBrowser = await launchBrowser(parseArgs([fixture.url, '--browser', fixture.browser, '--private']));
  t.after(() => ownedBrowser.cleanup());
  const control = await connectCdp(ownedBrowser.endpoint);
  t.after(() => control.close());
  const before = new Set((await control.send('Target.getTargets')).targetInfos.map(info => info.targetId));
  native = await consentEndpoint(t, ownedBrowser.endpoint);
  const directory = personalDirectory(fixture);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), `${native.port}\n${native.path}`);
  const result = await fixture.inspect([
    fixture.url, '--browser', fixture.browser, '--quiet', '--wait-ms', '500', '--no-network-idle', '--timeout', '1000',
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Cleanup incomplete:.*owned target/i);
  const targets = (await control.send('Target.getTargets')).targetInfos;
  assert.ok([...before].every(id => targets.some(target => target.targetId === id)));
  const orphan = targets.find(target => !before.has(target.targetId) && target.url === fixture.url);
  assert.ok(orphan, 'A disconnected borrowed browser cannot be forcibly cleaned');
  assert.ok(result.stderr.includes(orphan.targetId), 'Cleanup diagnostics identify only the proven owned target');
  assert.ok((await control.send('Browser.getVersion')).product);
  await control.send('Target.closeTarget', { targetId: orphan.targetId });
});


test('F-R1: --managed --temp under Git-managed home writes dataRoot()/.gitignore before profile creation without clearManagedSession creating .gitignore', { timeout: 45000 }, async (t) => {
  const fixture = workspace(t);
  fs.mkdirSync(path.join(fixture.home, '.git'), { recursive: true });

  // Standalone --clear-session must not write dataRoot()/.gitignore.
  const clearRes = fixture.cli(['--clear-session', '--quiet']);
  assert.equal(clearRes.status, 0, clearRes.stderr);
  assert.equal(fs.existsSync(path.join(fixture.dataDirectory, '.gitignore')), false);

  let browser;
  try {
    browser = findBrowser(process.env.AGENTSEYE_BROWSER);
  } catch {
    t.skip('No installed Chromium browser');
    return;
  }

  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>Git-home managed temp</title><h1>OK</h1>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // Run against isolated temp git-home (no AGENTSEYE_DATA_DIR override) so OS-default dataRoot() is exercised.
  const runRes = await fixture.inspect([
    url,
    '--browser',
    browser,
    '--no-sandbox',
    '--managed',
    '--temp',
    '--quiet',
    '--wait-ms',
    '0',
    '--no-network-idle',
  ]);
  assert.equal(runRes.status, 0, runRes.stderr);
  if (process.platform !== 'darwin') {
    assert.equal(fs.readFileSync(path.join(fixture.dataDirectory, '.gitignore'), 'utf8'), '*\n');
  }
  const tmpBase = path.join(fixture.root, '.agentsEye');
  assert.equal(fs.readFileSync(path.join(tmpBase, '.gitignore'), 'utf8'), '*\n');
});
