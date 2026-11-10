import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findBrowser } from '../../dist/agentsEye.mjs';

const SCRIPT_PATH = path.resolve('dist/agentsEye.mjs');

test('browser inspection against local test page', async (t) => {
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

  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-browser-test-'));
  const cliEnv = {
    ...process.env,
    AGENTSEYE_DATA_DIR: path.join(testCwd, 'data'),
    TEMP: testCwd,
    TMP: testCwd,
    TMPDIR: testCwd,
  };

  // Start a local HTTP server
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>agentsEye Test Page</title></head>
<body>
  <h1>Hello World</h1>
  <p id="intro">Inspection test</p>
</body>
</html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testUrl = `http://127.0.0.1:${port}/`;

  try {
    const { status, stdout, stderr } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        SCRIPT_PATH,
        testUrl,
        '--managed',
        '--ephemeral',
        '--timeout',
        '5000',
        '--no-network-idle',
      ], {
        cwd: testCwd,
        env: cliEnv,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => { resolve({ status, stdout, stderr }); });
    });

    assert.equal(status, 0, `Expected inspection to exit with 0, got ${status}. Stderr: ${stderr}`);
    const output = JSON.parse(stdout);
    assert.equal(output.ok, true);
    assert.equal(output.target.title, 'agentsEye Test Page');
    assert.equal(output.target.httpStatus, 200);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('action execution output: clean JSON stdout by default and text summary in text format', async (t) => {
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

  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-action-test-'));
  const cliEnv = {
    ...process.env,
    AGENTSEYE_DATA_DIR: path.join(testCwd, 'data'),
    TEMP: testCwd,
    TMP: testCwd,
    TMPDIR: testCwd,
  };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>Action Test</title></head>
<body>
  <button id="test-btn" type="button">Click Me</button>
</body>
</html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testUrl = `http://127.0.0.1:${port}/`;

  try {
    // 1. JSON mode (default)
    const jsonRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        SCRIPT_PATH,
        testUrl,
        '--managed',
        '--click',
        '#test-btn',
        '--ephemeral',
        '--timeout',
        '5000',
        '--no-network-idle',
      ], { cwd: testCwd, env: cliEnv });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => { resolve({ status, stdout, stderr }); });
    });

    assert.equal(jsonRes.status, 0, `JSON mode exit 0. Stderr: ${jsonRes.stderr}`);
    assert.doesNotMatch(jsonRes.stdout, /^✓ Executed/m, 'JSON stdout must not have plain text action lines');
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, true);

    // 2. Text mode
    const textRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        SCRIPT_PATH,
        testUrl,
        '--managed',
        '--click',
        '#test-btn',
        '--format',
        'text',
        '--ephemeral',
        '--timeout',
        '5000',
        '--no-network-idle',
      ], { cwd: testCwd, env: cliEnv });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => { resolve({ status, stdout, stderr }); });
    });

    assert.equal(textRes.status, 0, `Text mode exit 0. Stderr: ${textRes.stderr}`);
    assert.match(textRes.stdout, /✓ Executed/);
    assert.match(textRes.stdout, /agentsEye v\d+\.\d+\.\d+/, 'Text mode should print the report summary');
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('matrix mode handles duplicate viewport dimensions without file collision errors', async (t) => {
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

  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-matrix-test-'));
  const cliEnv = {
    ...process.env,
    AGENTSEYE_DATA_DIR: path.join(testCwd, 'data'),
    TEMP: testCwd,
    TMP: testCwd,
    TMPDIR: testCwd,
  };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body><h1>Matrix Test</h1></body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testUrl = `http://127.0.0.1:${port}/`;

  try {
    const { status, stdout, stderr } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        SCRIPT_PATH,
        testUrl,
        '--managed',
        '--viewports',
        'xl,desktop',
        '--screenshot',
        'matrix.png',
        '--ephemeral',
        '--timeout',
        '5000',
        '--no-network-idle',
      ], { cwd: testCwd, env: cliEnv });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => { resolve({ status, stdout, stderr }); });
    });

    assert.equal(status, 0, `Expected matrix inspection to succeed with 0. Stderr: ${stderr}`);
    const output = JSON.parse(stdout);
    assert.equal(output.ok, true);
    assert.ok(output.matrix);
    assert.equal(output.matrix.viewports.length, 2);
    assert.ok(output.matrix.viewports.every((vp) => vp.screenshots >= 1));
    assert.ok(fs.statSync(path.join(testCwd, 'matrix.png')).size > 100);
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('matrix mode captures valid non-empty PNG screenshots across breakpoints (mobile,lg,xl)', async (t) => {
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

  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-matrix3-test-'));
  const cliEnv = {
    ...process.env,
    AGENTSEYE_DATA_DIR: path.join(testCwd, 'data'),
    TEMP: testCwd,
    TMP: testCwd,
    TMPDIR: testCwd,
  };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Matrix 3</title></head><body>' +
        '<div style="width:500px;height:40px;background:#0a84ff">Wide block</div>' +
        '<button id="act" type="button" style="min-height:44px;min-width:100px">Action</button>' +
        '<script>' +
        'document.getElementById("act").onclick = () => {' +
        '  if (window.innerWidth < 1024) {' +
        '    const d = document.createElement("div"); d.id = "mobile-done"; document.body.append(d);' +
        '  }' +
        '};' +
        '</script></body></html>',
    );
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testUrl = `http://127.0.0.1:${port}/`;

  try {
    const runResult = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          testUrl,
          '--managed',
          '--viewports',
          'mobile,lg,xl',
          '--click',
          '#act',
          '--wait-after',
          '#mobile-done',
          '--timeout',
          '3500',
          '--no-network-idle',
          '--wait-ms',
          '0',
          '--quiet',
        ],
        { cwd: testCwd, env: cliEnv },
      );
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

    assert.equal(runResult.status, 0, `Expected 0, stderr: ${runResult.stderr}`);
    const summary = JSON.parse(runResult.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.matrix.viewports.length, 3);
    assert.ok(summary.matrix.viewports.every((vp) => vp.screenshots >= 1));

    const showMatrix = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [SCRIPT_PATH, 'show', summary.run.id, 'matrix', '--no-max-output'],
        { cwd: testCwd, env: cliEnv },
      );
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
    assert.equal(showMatrix.status, 0, showMatrix.stderr);
    const { data: matrix } = JSON.parse(showMatrix.stdout);
    assert.equal(matrix.snapshots.length, 3);
    for (const snap of matrix.snapshots) {
      assert.ok(snap.screenshots.length >= 1, `Missing screenshot on ${snap.environment.viewport.width}`);
      for (const shot of snap.screenshots) {
        const stat = fs.statSync(shot.path);
        assert.ok(stat.size > 1000, `Expected non-empty PNG > 1KB at ${shot.path}, got ${stat.size}`);
        const header = fs.readFileSync(shot.path).subarray(0, 8);
        assert.deepEqual([...header], [137, 80, 78, 71, 13, 10, 26, 10], 'Expected PNG header');
      }
    }
    assert.equal(matrix.snapshots[0].issues.some((i) => i.code === 'horizontal-document-overflow'), true);
    assert.equal(matrix.snapshots[1].issues.some((i) => i.code === 'horizontal-document-overflow'), false);
    assert.equal(matrix.snapshots[2].issues.some((i) => i.code === 'horizontal-document-overflow'), false);

    const showWarnings = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [SCRIPT_PATH, 'show', summary.run.id, 'warnings', '--no-max-output'],
        { cwd: testCwd, env: cliEnv },
      );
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
    assert.equal(showWarnings.status, 0, showWarnings.stderr);
    const { data: warnings } = JSON.parse(showWarnings.stdout);
    assert.ok(warnings.some((w) => w.startsWith('[1024x768]') && w.includes('--wait-after')));
    assert.ok(warnings.some((w) => w.startsWith('[1280x800]') && w.includes('--wait-after')));
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
