import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findBrowser } from '../../dist/agentsEye.mjs';

const SCRIPT_PATH = path.resolve('dist/agentsEye.mjs');

function getBrowserOrSkip(t) {
  let browserPath = null;
  try {
    browserPath = findBrowser(null);
  } catch {
    browserPath = null;
  }
  if (!browserPath) {
    t.skip('SKIPPED: No installed Chromium browser found on system');
    return null;
  }
  return browserPath;
}

async function runInspectWithServer(html, cliArgs) {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testUrl = `http://127.0.0.1:${port}/`;
  const testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-ui-diag-'));

  try {
    const { status, stdout, stderr } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        SCRIPT_PATH,
        testUrl,
        '--managed',
        '--ephemeral',
        '--timeout',
        '20000',
        ...cliArgs,
      ], {
        cwd: testCwd,
        env: {
          ...process.env,
          AGENTSEYE_DATA_DIR: path.join(testCwd, 'data'),
          TEMP: testCwd,
          TMP: testCwd,
          TMPDIR: testCwd,
        },
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => { resolve({ status, stdout, stderr }); });
    });

    let report = null;
    if (status === 0 && stdout.trim()) {
      try {
        report = JSON.parse(stdout);
      } catch (err) {
        throw new Error(`Failed to parse JSON output: ${err.message}. Stdout: ${stdout}`);
      }
    }

    return { status, stdout, stderr, report };
  } finally {
    server.close();
    fs.rmSync(testCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

test('1. Horizontal Document Overflow on Mobile', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <div style="width: 800px; height: 100px; background: red;">Overflow Box</div>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--viewport', '375x667',
    '--mobile',
    '--focus', 'issues',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report, 'Expected JSON report output');
  assert.ok(Array.isArray(report.issues), 'Expected report.issues to be an array');

  const overflowIssue = report.issues.find((issue) => issue.code === 'horizontal-document-overflow');
  assert.ok(overflowIssue, 'Expected issues to contain "horizontal-document-overflow"');

  // Verify overflow element selector / CSS path is captured
  assert.ok(Array.isArray(overflowIssue.elements) && overflowIssue.elements.length >= 1, 'Expected overflow elements array');
  const hasDivSelector = overflowIssue.elements.some((el) => typeof el.cssPath === 'string' && el.cssPath.includes('div'));
  assert.ok(hasDivSelector, 'Expected overflow element CSS path / selector to capture the div element');
});

test('2. Runtime Uncaught JS Exception', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head></head>
<body>
  <script>
    window.addEventListener('DOMContentLoaded', () => {
      throw new TypeError('Cannot read properties of undefined (reading calculateTotal)');
    });
  </script>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--focus', 'issues',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report, 'Expected JSON report output');
  assert.ok(report.errors, 'Expected report.errors object');

  const uncaughtCount = report.errors.uncaughtCount ?? report.errors.uncaught?.length ?? 0;
  assert.ok(uncaughtCount >= 1, `Expected uncaughtCount >= 1, got ${uncaughtCount}`);

  const uncaughtList = report.errors.uncaught || [];
  const foundMessage = uncaughtList.some((err) => {
    const text = err.text || err.message || JSON.stringify(err);
    return text.includes('Cannot read properties of undefined');
  });
  assert.ok(foundMessage, 'Expected errors.uncaught to capture error message "Cannot read properties of undefined"');
});

test('3. Console Errors and Warnings', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head></head>
<body>
  <script>
    console.error('Failed to load user profile: 401 Unauthorized');
    console.warn('Deprecated API used');
  </script>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--focus', 'console',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report, 'Expected JSON report output');
  assert.ok(report.console, 'Expected console object in focus report');

  // Verify console counts
  assert.ok(report.console.counts, 'Expected console.counts object');
  assert.ok(report.console.counts.error >= 1, `Expected console.counts.error >= 1, got ${report.console.counts.error}`);
  assert.ok(report.console.counts.warn >= 1, `Expected console.counts.warn >= 1, got ${report.console.counts.warn}`);

  // Verify console.errors contains the message and entry
  assert.ok(Array.isArray(report.console.errors), 'Expected console.errors array');
  assert.ok(report.console.errors.length >= 1, 'Expected at least 1 entry in console.errors');

  const foundErrorEntry = report.console.errors.some((entry) => {
    const text = entry.text || entry.message || (Array.isArray(entry.args) ? entry.args.join(' ') : '');
    return text.includes('Failed to load user profile: 401 Unauthorized');
  });
  assert.ok(foundErrorEntry, 'Expected console.errors to contain "Failed to load user profile: 401 Unauthorized"');
});

test('4. Headings Outline and Landmarks Extraction', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head></head>
<body>
  <header><nav>Nav</nav></header>
  <main>
    <h1>Dashboard</h1>
    <section>
      <h2>Metrics</h2>
    </section>
  </main>
  <footer>Footer</footer>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--summary-only',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report, 'Expected JSON report output');

  // Verify landmarks contains header, navigation, main
  assert.ok(report.landmarks, 'Expected landmarks in report');
  assert.ok(report.landmarks.header && report.landmarks.header.count >= 1, 'Expected header landmark');
  assert.ok(report.landmarks.navigation && report.landmarks.navigation.count >= 1, 'Expected navigation landmark');
  assert.ok(report.landmarks.main && report.landmarks.main.count >= 1, 'Expected main landmark');

  // Verify headings outline extracts h1: Dashboard, h2: Metrics
  const outline = report.headings?.outline ||
    report.headingsOutline ||
    (report.headings?.items ?? []).map((h) => `${h.tag || `h${h.level}`}: ${h.text}`);

  assert.ok(Array.isArray(outline) && outline.length >= 2, `Expected outline with at least 2 headings, got ${JSON.stringify(outline)}`);
  assert.ok(outline.some((item) => item.includes('h1: Dashboard')), 'Expected headings outline to include "h1: Dashboard"');
  assert.ok(outline.some((item) => item.includes('h2: Metrics')), 'Expected headings outline to include "h2: Metrics"');
});

test('5. Form Inputs and Small Touch Targets on Mobile', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <form>
    <input id="email" style="font-size: 13px;" />
    <button id="btn" style="width: 20px; height: 20px;">X</button>
  </form>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--viewport', '375x667',
    '--mobile',
    '--focus', 'issues',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report, 'Expected JSON report output');
  assert.ok(Array.isArray(report.issues), 'Expected report.issues array');

  // Verify input-font-below-16px (risk for iOS auto-zoom)
  const fontIssue = report.issues.find((issue) => issue.code === 'input-font-below-16px');
  assert.ok(fontIssue, 'Expected issues to contain "input-font-below-16px"');
  assert.ok(fontIssue.message?.includes('13px') || fontIssue.cssPath?.includes('email'), 'Expected input font issue to reference 13px or email input');

  // Verify small-touch-target
  const touchIssue = report.issues.find((issue) => issue.code === 'small-touch-target');
  assert.ok(touchIssue, 'Expected issues to contain "small-touch-target"');
  assert.ok(touchIssue.message?.includes('20x20') || touchIssue.cssPath?.includes('btn'), 'Expected touch target issue to reference 20x20 or btn');
});

test('5b. Desktop viewport suppresses small-touch-target, ignores dev overlays, and mobile keeps dimensions before long cssPath', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const deepOpen = '<div class="nested-wrapper-container">'.repeat(8);
  const deepClose = '</div>'.repeat(8);
  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  ${deepOpen}<button id="nameless-icon" style="width: 22px; height: 22px; padding: 0; border: 0;"></button>${deepClose}
  <nextjs-portal><button id="dev-overlay-btn" style="width: 20px; height: 20px;">Dev</button></nextjs-portal>
</body>
</html>`;

  const desktop = await runInspectWithServer(html, ['--desktop', '--focus', 'issues', '--quiet']);
  assert.equal(desktop.status, 0, desktop.stderr);
  assert.equal(
    desktop.report.issues.filter((i) => i.code === 'small-touch-target').length,
    0,
    'Desktop viewport must not emit small-touch-target issues',
  );

  const mobile = await runInspectWithServer(html, ['--mobile', '--summary-only', '--quiet']);
  assert.equal(mobile.status, 0, mobile.stderr);
  const mobileTouch = mobile.report.issues.filter((i) => i.code === 'small-touch-target');
  assert.equal(mobileTouch.length, 1, 'Dev overlay button must be excluded on mobile too');
  assert.ok(
    mobileTouch[0].message.includes('22x22'),
    `Dimensions must precede long cssPath in 140-char summary truncation: ${mobileTouch[0].message}`,
  );
});

test('6. Interactive control states (checked, expanded, selected, required)', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <input id="cb-on" type="checkbox" checked required aria-label="Accept terms" />
  <input id="cb-off" type="checkbox" aria-label="Newsletter" />
  <input id="rd-on" type="radio" name="plan" checked aria-label="Pro plan" />
  <div id="cb-mixed" role="checkbox" aria-checked="mixed" tabindex="0" style="display: inline-block; width: 80px; height: 24px;">Partial</div>
  <button id="exp-on" type="button" aria-expanded="true">Menu Open</button>
  <button id="exp-off" type="button" aria-expanded="false">Menu Closed</button>
  <details open><summary id="sum-open">Open Details</summary><p>Visible</p></details>
  <details><summary id="sum-closed">Closed Details</summary><p>Hidden</p></details>
  <button id="tab-on" type="button" role="tab" aria-selected="true">Tab One</button>
  <button id="tab-off" type="button" role="tab" aria-selected="false">Tab Two</button>
  <select id="opts" size="2" style="width: 160px; height: 60px;" aria-label="Options">
    <option id="opt-on" value="a" selected tabindex="0">Alpha</option>
    <option id="opt-off" value="b" tabindex="0">Beta</option>
  </select>
  <input id="req-text" type="text" required aria-label="Username" />
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--focus', 'interactive',
    '--no-max-output',
    '--no-network-idle',
    '--wait-ms', '0',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  assert.ok(report?.interactive?.items, 'Expected interactive.items array');

  const byId = (id) => report.interactive.items.find((item) => item.cssPath?.includes(`#${id}`));

  assert.equal(byId('cb-on')?.checked, true);
  assert.equal(byId('cb-on')?.required, true);
  assert.equal(byId('cb-off')?.checked, false);
  assert.equal(byId('rd-on')?.checked, true);
  assert.equal(byId('cb-mixed')?.checked, 'mixed');

  assert.equal(byId('exp-on')?.expanded, true);
  assert.equal(byId('exp-off')?.expanded, false);
  assert.equal(byId('sum-open')?.expanded, true);
  assert.equal(byId('sum-closed')?.expanded, false);

  assert.equal(byId('tab-on')?.selected, true);
  assert.equal(byId('tab-off')?.selected, false);
  assert.equal(byId('opt-on')?.selected, true);
  assert.equal(byId('opt-off')?.selected, undefined);

  assert.equal(byId('req-text')?.required, true);
});

test('7. Wide-gamut oklch() and color(srgb) backgrounds do not trigger false-positive low-text-contrast', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<body style="background-color: rgb(255, 255, 255); margin: 0;">
  <div id="oklch-card" style="background-color: oklch(0.22 0.04 250); padding: 16px;">
    <p id="oklch-text" style="color: rgb(255, 255, 255); font-size: 16px;">White on dark oklch</p>
  </div>
  <div id="srgb-card" style="background-color: color(srgb 0.12 0.12 0.18); padding: 16px;">
    <p id="srgb-text" style="color: rgb(255, 255, 255); font-size: 16px;">White on dark srgb</p>
  </div>
  <div style="background-color: rgb(245, 245, 245); padding: 16px;">
    <p id="real-low" style="color: rgb(225, 225, 225); font-size: 16px;">Actual low contrast</p>
  </div>
</body>
</html>`;

  const { status, stderr, report } = await runInspectWithServer(html, [
    '--focus', 'issues',
    '--no-max-output',
    '--no-network-idle',
    '--wait-ms', '0',
    '--quiet',
  ]);

  assert.equal(status, 0, `Expected exit code 0, got ${status}. Stderr: ${stderr}`);
  const contrastIssues = (report.issues || []).filter((i) => i.code === 'low-text-contrast');
  assert.equal(
    contrastIssues.some((i) => i.cssPath?.includes('oklch-text')),
    false,
    `Unexpected low-text-contrast on oklch() card: ${JSON.stringify(contrastIssues)}`,
  );
  assert.equal(
    contrastIssues.some((i) => i.cssPath?.includes('srgb-text')),
    false,
    `Unexpected low-text-contrast on color(srgb) card: ${JSON.stringify(contrastIssues)}`,
  );
  assert.equal(
    contrastIssues.some((i) => i.cssPath?.includes('real-low')),
    true,
    'Expected genuine low-contrast rgb text to still emit low-text-contrast',
  );
});

test('8. Off-canvas left drawer and clipped html/body overflow-x do not trigger false horizontal-document-overflow', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const fixtures = [
    {
      name: 'off-canvas left drawer',
      html: `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin: 0;">
  <aside id="left-drawer" style="position: fixed; top: 0; left: 0; width: 260px; height: 100vh; transform: translateX(-100%); background: #111; color: #fff;">
    Drawer Menu
  </aside>
  <main style="padding: 16px;">Main Content</main>
</body>
</html>`,
    },
    {
      name: 'html/body overflow-x: hidden with non-scrolling scrollWidth',
      html: `<!DOCTYPE html>
<html style="overflow-x: hidden;">
<head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin: 0; overflow-x: hidden;">
  <div id="fixed-bleed-hidden" style="position: fixed; top: 10px; right: -40px; width: 120px; height: 40px; background: #0a84ff;">Bleed</div>
  <main style="padding: 16px;">Main Content</main>
</body>
</html>`,
    },
    {
      name: 'html/body overflow-x: clip with non-scrolling scrollWidth',
      html: `<!DOCTYPE html>
<html style="overflow-x: clip;">
<head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin: 0; overflow-x: clip;">
  <div id="fixed-bleed-clip" style="position: fixed; top: 10px; right: -40px; width: 120px; height: 40px; background: #0a84ff;">Bleed</div>
  <main style="padding: 16px;">Main Content</main>
</body>
</html>`,
    },
  ];

  for (const fixture of fixtures) {
    const { status, stderr, report } = await runInspectWithServer(fixture.html, [
      '--viewport', '375x667',
      '--mobile',
      '--focus', 'issues',
      '--no-max-output',
      '--no-network-idle',
      '--wait-ms', '0',
      '--quiet',
    ]);

    assert.equal(status, 0, `${fixture.name}: expected exit 0, got ${status}. Stderr: ${stderr}`);
    assert.ok(
      (report.layout?.documentScrollWidth ?? 0) <= 376,
      `${fixture.name}: expected non-scrolling documentScrollWidth <= 376, got ${report.layout?.documentScrollWidth}`,
    );
    assert.equal(
      report.layout?.horizontalOverflow,
      false,
      `${fixture.name}: expected horizontalOverflow=false, got ${JSON.stringify(report.layout)}`,
    );
    assert.equal(
      (report.issues || []).some((i) => i.code === 'horizontal-document-overflow'),
      false,
      `${fixture.name}: unexpected horizontal-document-overflow issue: ${JSON.stringify(report.issues)}`,
    );
  }
});


test('F-R5(c): nested shadow roots inside dev overlays are excluded from small-touch-target on mobile', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <button id="real-small" style="width: 22px; height: 22px; padding: 0; border: 0;"></button>
  <nextjs-portal></nextjs-portal>
  <vite-error-overlay></vite-error-overlay>
  <script>
    for (const hostSelector of ['nextjs-portal', 'vite-error-overlay']) {
      const outer = document.querySelector(hostSelector);
      const outerShadow = outer.attachShadow({ mode: 'open' });
      const inner = document.createElement('overlay-panel');
      outerShadow.appendChild(inner);
      const innerShadow = inner.attachShadow({ mode: 'open' });
      const btn = document.createElement('button');
      btn.textContent = 'x';
      btn.style.cssText = 'width: 18px; height: 18px; padding: 0; border: 0;';
      innerShadow.appendChild(btn);
    }
  </script>
</body>
</html>`;

  const mobile = await runInspectWithServer(html, ['--mobile', '--focus', 'issues', '--quiet']);
  assert.equal(mobile.status, 0, mobile.stderr);
  const mobileTouch = mobile.report.issues.filter((i) => i.code === 'small-touch-target');
  assert.equal(mobileTouch.length, 1, `Nested shadow overlay buttons must be excluded: ${JSON.stringify(mobileTouch)}`);
  assert.ok(mobileTouch[0].message.includes('22x22'), mobileTouch[0].message);
});

test('H5: default mobile reporting uses WCAG <24px issues, aggregates <44px in page.metrics.touchTargetsBelow44, and --target-size=hig restores 44px issues', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <button id="below-24" style="width: 20px; height: 20px; padding: 0; border: 0;">Tiny</button>
  <button id="at-24" style="width: 24px; height: 24px; padding: 0; border: 0;">Min</button>
  <button id="at-40" style="width: 40px; height: 40px; padding: 0; border: 0;">Mid</button>
  <button id="at-48" style="width: 48px; height: 48px; padding: 0; border: 0;">Large</button>
</body>
</html>`;

  const wcag = await runInspectWithServer(html, ['--focus', 'issues', '--quiet']);
  assert.equal(wcag.status, 0, wcag.stderr);
  const wcagTouch = wcag.report.issues.filter((i) => i.code === 'small-touch-target');
  assert.equal(wcagTouch.length, 1, `Only <24px should fail WCAG by default: ${JSON.stringify(wcagTouch)}`);
  assert.ok(wcagTouch[0].message.includes('20x20'));
  assert.equal(wcag.report.layout?.touchTargetsBelow44, 3);

  const hig = await runInspectWithServer(html, ['--target-size=hig', '--focus', 'issues', '--quiet']);
  assert.equal(hig.status, 0, hig.stderr);
  const higTouch = hig.report.issues.filter((i) => i.code === 'small-touch-target');
  assert.equal(higTouch.length, 3, `All three <44px targets should fail under hig: ${JSON.stringify(higTouch)}`);
  assert.equal(hig.report.layout?.touchTargetsBelow44, 3);

  const desktop = await runInspectWithServer(html, ['--desktop', '--focus', 'issues', '--quiet']);
  assert.equal(desktop.status, 0, desktop.stderr);
  assert.equal(desktop.report.issues.filter((i) => i.code === 'small-touch-target').length, 0);
  assert.equal(desktop.report.layout?.touchTargetsBelow44, null);
});

test('H3: dev overlays are excluded from interactive, headings, landmarks, dom, and issues by default, and included with --include-dev-overlay', async (t) => {
  if (!getBrowserOrSkip(t)) return;

  const html = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width"></head>
<body>
  <main>
    <h1>App Dashboard</h1>
    <button id="app-btn" type="button" style="width: 120px; height: 48px;">Save App</button>
  </main>
  <nextjs-portal>
    <nav class="error-overlay-pagination"><button id="light-dev-btn" type="button">Light Dev Button</button></nav>
  </nextjs-portal>
  <vite-error-overlay></vite-error-overlay>
  <script>
    const portal = document.querySelector('nextjs-portal');
    const portalShadow = portal.attachShadow({ mode: 'open' });
    portalShadow.innerHTML = '<div role="dialog"><h2>Upgrade Next.js to a safe version.</h2><button id="shadow-dev-btn" style="width: 18px; height: 18px;">Open Next.js Dev Tools</button></div>';
    const vite = document.querySelector('vite-error-overlay');
    const viteShadow = vite.attachShadow({ mode: 'open' });
    viteShadow.innerHTML = '<h3>Vite Runtime Error</h3><button id="vite-btn">Dismiss</button>';
  </script>
</body>
</html>`;

  const def = await runInspectWithServer(html, ['--full', '--no-max-output', '--quiet']);
  assert.equal(def.status, 0, def.stderr);
  assert.equal(def.report.meta?.devOverlayDetected, true);
  assert.deepEqual(
    def.report.headings.items.map((h) => h.text),
    ['App Dashboard'],
  );
  assert.equal(def.report.landmarks.navigation.count, 0);
  assert.equal(def.report.landmarks.dialog.count, 0);
  assert.deepEqual(
    def.report.interactive.items.map((i) => i.name),
    ['Save App'],
  );
  assert.equal(def.report.issues.filter((i) => i.code === 'small-touch-target').length, 0);
  assert.equal(JSON.stringify(def.report.dom.tree).includes('nextjs-portal'), false);
  assert.equal(JSON.stringify(def.report.dom.tree).includes('vite-error-overlay'), false);

  const summary = await runInspectWithServer(html, ['--summary-only', '--quiet']);
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(summary.report.devOverlayDetected, true);

  const included = await runInspectWithServer(html, ['--full', '--no-max-output', '--include-dev-overlay', '--quiet']);
  assert.equal(included.status, 0, included.stderr);
  assert.equal(included.report.meta?.devOverlayDetected, true);
  assert.ok(included.report.headings.items.some((h) => h.text.includes('Upgrade Next.js')));
  assert.ok(included.report.landmarks.dialog.count >= 1);
  assert.ok(included.report.interactive.items.some((i) => i.name.includes('Open Next.js Dev Tools')));
});
