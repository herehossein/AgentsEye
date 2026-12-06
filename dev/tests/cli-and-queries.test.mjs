import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  parseArgs,
  parseViewport,
  queryReport,
  focusReport,
  minimalSummary,
  formatText,
  serializeOutput,
  TAILWIND_VIEWPORTS,
  MATRIX_VIEWPORTS,
  DEFAULTS,
  SCHEMA_VERSION,
  REF_PREFIX,
  REF_REGEX,
  REF_ATTR,
  REF_REGISTRY_SLOT,
  DEFAULT_SUMMARY_INTERACTIVE_LIMIT,
  FOCUS_SLICES,
} from '../../dist/agentsEye.mjs';

test('CLI --help: documents supported flag effects and limitations', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url)), '--help'],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);

  const entries = result.stdout.split(/\r?\n(?= {2}\S)/);
  assert.match(
    entries.find((text) => text.startsWith('  - Document interception')) ?? '',
    /Document interception is on by default; --header\/--block extend it to all request types/i,
  );

  for (const [flag, meanings] of [
    ['--block', [/all request types/i]],
    ['--browser-arg', [
      /<arg>/, /repeatable/i, /newly launched Chromium only/i,
      /not used with --cdp/i, /denylisted.*rejected/i,
    ]],
    ['--no-max-output', [
      /disables only the stdout.*cap/i, /summary sampling and collection limits remain/i,
      /does not enable --full/i,
    ]],
    ['--depth', [
      /<n>/, /integer.*0-100/i, /compact interactive tree display/i,
      /--focus interactive --compact/, /not DOM traversal.*--max-depth/i,
      /collected interactive\.items remain unchanged/i,
    ]],
  ]) {
    const entry = entries.find((text) => text.startsWith(`  ${flag} `));
    assert.ok(entry, `--help must list ${flag}`);
    for (const meaning of meanings) {
      assert.match(entry.replace(/\s+/g, ' '), meaning, `--help must explain ${flag} accurately`);
    }
  }
});

test('parseArgs: valid flags and viewport parsing', () => {
  const options = parseArgs(['http://example.com', '--viewport', '375x812', '--focus', 'issues', '--quiet']);
  assert.equal(options.url, 'http://example.com');
  assert.equal(options.viewport.width, 375);
  assert.equal(options.viewport.height, 812);
  assert.equal(options.focus, 'issues');
  assert.equal(options.quiet, true);
});

test('parseArgs: accepts --compact, -c, --delta, and --content-boundaries', () => {
  const o1 = parseArgs(['http://example.com', '--compact', '--delta', '--content-boundaries']);
  assert.equal(o1.compact, true);
  assert.equal(o1.delta, true);
  assert.equal(o1.contentBoundaries, true);

  const o2 = parseArgs(['http://example.com', '-c']);
  assert.equal(o2.compact, true);
});

test('parseArgs: validates --max-output', () => {
  const opts = parseArgs(['http://example.com', '--max-output', '5000']);
  assert.equal(opts.maxOutput, 5000);

  assert.throws(
    () => parseArgs(['http://example.com', '--max-output', 'invalid']),
    /--max-output requires a positive integer/
  );
  assert.throws(
    () => parseArgs(['http://example.com', '--max-output', '0']),
    /--max-output must be greater than 0/
  );
  assert.throws(
    () => parseArgs(['http://example.com', '--max-output', '-10']),
    /--max-output requires a positive integer/
  );
});

test('parseArgs: rejects invalid viewport format', () => {
  assert.throws(
    () => parseArgs(['http://example.com', '--viewport', 'invalid']),
    /--viewport expects WIDTHxHEIGHT/
  );
});

test('parseArgs: rejects invalid focus slice', () => {
  assert.throws(
    () => parseArgs(['http://example.com', '--focus', 'unknown-slice']),
    /--focus expects one of/
  );
});

test('constants: ref configuration and interactive focus slice contracts', () => {
  assert.equal(REF_PREFIX, '@e');
  assert.equal(REF_ATTR, 'data-agentseye-ref');
  assert.equal(REF_REGISTRY_SLOT, '__agentsEyeRefsV1');
  assert.equal(DEFAULT_SUMMARY_INTERACTIVE_LIMIT, 12);
  assert.match('@e1', REF_REGEX);
  assert.match('@e42', REF_REGEX);
  assert.ok(!REF_REGEX.test('@invalid'));
  assert.ok(FOCUS_SLICES.includes('interactive'));
  assert.equal(DEFAULTS.maxOutput, 12000);
  assert.equal(DEFAULTS.compact, false);
  assert.equal(DEFAULTS.delta, false);
  assert.equal(DEFAULTS.contentBoundaries, false);
  const options = parseArgs(['http://example.com', '--focus', 'interactive']);
  assert.equal(options.focus, 'interactive');
});

test('parseArgs: rejects malformed header formats', () => {
  assert.throws(
    () => parseArgs(['http://example.com', '--header', 'NoColonHeader']),
    /--header expects "Name: Value"/
  );
});

test('parseArgs: rejects unknown options', () => {
  assert.throws(
    () => parseArgs(['http://example.com', '--unknown-flag']),
    /Unknown option: --unknown-flag/
  );
});

test('queryReport: queries safe nested properties', () => {
  const dummyReport = {
    ok: true,
    run: { id: 'test-run' },
    page: {
      metrics: {
        overflowElements: [{ selector: '.banner', scrollWidth: 500 }],
        horizontalOverflow: true,
      },
    },
    network: {
      failures: [{ url: 'http://api.com/failed', status: 500 }],
    },
    errors: { uncaught: [] },
    dialogs: { count: 0 },
  };

  const res1 = queryReport(dummyReport, 'page.metrics.overflowElements');
  assert.equal(res1.ok, true);
  assert.deepEqual(res1.data, [{ selector: '.banner', scrollWidth: 500 }]);

  const res2 = queryReport(dummyReport, 'network.failures');
  assert.equal(res2.data.length, 1);
  assert.equal(res2.data[0].status, 500);
});

test('queryReport: supports bracket array indexing like interactive.items[15]', () => {
  const dummyReport = {
    ok: true,
    run: { id: 'test-run' },
    interactive: {
      items: [
        { ref: '@e1', tag: 'button', name: 'First' },
        { ref: '@e2', tag: 'a', name: 'Second' },
      ],
    },
    errors: { uncaught: [] },
    dialogs: { count: 0 },
  };

  const resBracket = queryReport(dummyReport, 'interactive.items[1]');
  assert.equal(resBracket.ok, true);
  assert.equal(resBracket.data.name, 'Second');

  const resNested = queryReport(dummyReport, 'interactive.items[0].name');
  assert.equal(resNested.data, 'First');

  const resDot = queryReport(dummyReport, 'interactive.items.1');
  assert.equal(resDot.data.name, 'Second');
});

test('queryReport: blocks prototype pollution and property traversal attacks', () => {
  const dummyReport = { ok: true, run: { id: 'test-run' }, target: { title: 'Test' } };

  assert.throws(
    () => queryReport(dummyReport, '__proto__.polluted'),
    /Queries are safe dot-separated property paths/
  );
  assert.throws(
    () => queryReport(dummyReport, 'constructor.prototype'),
    /Queries are safe dot-separated property paths/
  );
  assert.throws(
    () => queryReport(dummyReport, 'non.existent.path'),
    /No saved property/
  );
});

test('focusReport: slices report correctly across known slices', () => {
  const dummyReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { title: 'Test' },
    layout: { horizontalOverflow: false },
    issues: [{ code: 'contrast-low' }],
    forms: { forms: [] },
    network: { requests: [] },
    performance: { page: {} },
    dom: { stats: {} },
    console: { entries: [] },
    errors: { uncaught: [] },
    dialogs: { count: 0 },
  };

  const issuesSlice = focusReport(dummyReport, 'issues');
  assert.ok(Array.isArray(issuesSlice.issues));
  assert.equal(issuesSlice.issues.length, 1);

  const formsSlice = focusReport(dummyReport, 'forms');
  assert.ok(formsSlice.forms);

  const netSlice = focusReport(dummyReport, 'network');
  assert.ok(netSlice.network);

  const perfSlice = focusReport(dummyReport, 'perf');
  assert.ok(perfSlice.performance);
});

test('viewport: default is mobile-first (375x667, mobile: true)', () => {
  const options = parseArgs(['http://example.com']);
  assert.equal(options.viewport.width, 375);
  assert.equal(options.viewport.height, 667);
  assert.equal(options.viewport.mobile, true);
  assert.equal(options.viewport.dpr, 1);
});

test('viewport: parses all standard Tailwind presets', () => {
  const presets = [
    { name: 'mobile', width: 375, height: 667, mobile: true },
    { name: 'sm', width: 640, height: 800, mobile: false },
    { name: 'md', width: 768, height: 1024, mobile: false },
    { name: 'lg', width: 1024, height: 768, mobile: false },
    { name: 'xl', width: 1280, height: 800, mobile: false },
    { name: '2xl', width: 1536, height: 960, mobile: false },
  ];

  for (const preset of presets) {
    const parsed = parseViewport(preset.name);
    assert.equal(parsed.width, preset.width, `Preset ${preset.name} width`);
    assert.equal(parsed.height, preset.height, `Preset ${preset.name} height`);
    assert.equal(parsed.mobile, preset.mobile, `Preset ${preset.name} mobile flag`);

    const options = parseArgs(['http://example.com', '--viewport', preset.name]);
    assert.equal(options.viewport.width, preset.width);
    assert.equal(options.viewport.height, preset.height);
    assert.equal(options.viewport.mobile, preset.mobile);
  }
});

test('viewport: supports custom dimensions and flags', () => {
  // Custom mobile-sized viewport
  const mobileCustom = parseArgs(['http://example.com', '--viewport', '412x915']);
  assert.equal(mobileCustom.viewport.width, 412);
  assert.equal(mobileCustom.viewport.height, 915);
  assert.equal(mobileCustom.viewport.mobile, true);

  // Custom desktop-sized viewport
  const desktopCustom = parseArgs(['http://example.com', '--viewport', '1920x1080']);
  assert.equal(desktopCustom.viewport.width, 1920);
  assert.equal(desktopCustom.viewport.height, 1080);
  assert.equal(desktopCustom.viewport.mobile, false);

  // Explicit --desktop / --no-mobile overrides mobile default
  const desktopOverride = parseArgs(['http://example.com', '--viewport', '375x667', '--desktop']);
  assert.equal(desktopOverride.viewport.mobile, false);

  const noMobileOverride = parseArgs(['http://example.com', '--no-mobile']);
  assert.equal(noMobileOverride.viewport.mobile, false);

  // Explicit --mobile forces mobile emulation even for desktop dimensions
  const mobileForced = parseArgs(['http://example.com', '--viewport', '1920x1080', '--mobile']);
  assert.equal(mobileForced.viewport.mobile, true);
});

test('viewport: --viewports enables matrix mode with custom list', () => {
  const options = parseArgs(['http://example.com', '--viewports', '375x667,sm,1024x768']);
  assert.equal(options.matrix, true);
  assert.ok(Array.isArray(options.customViewports));
  assert.equal(options.customViewports.length, 3);
  assert.equal(options.customViewports[0].width, 375);
  assert.equal(options.customViewports[1].width, 640);
  assert.equal(options.customViewports[2].width, 1024);
});

test('viewport: MATRIX_VIEWPORTS contains mobile and standard Tailwind breakpoints', () => {
  assert.equal(MATRIX_VIEWPORTS.length, 6);
  assert.deepEqual(
    MATRIX_VIEWPORTS.map((v) => v.width),
    [375, 640, 768, 1024, 1280, 1536]
  );
  assert.equal(MATRIX_VIEWPORTS[0].mobile, true);
  assert.equal(MATRIX_VIEWPORTS[1].mobile, false);
});

test('viewport: DEFAULTS.breakpoints includes Tailwind 2xl (1536px)', () => {
  assert.ok(DEFAULTS.breakpoints.includes(640));
  assert.ok(DEFAULTS.breakpoints.includes(768));
  assert.ok(DEFAULTS.breakpoints.includes(1024));
  assert.ok(DEFAULTS.breakpoints.includes(1280));
  assert.ok(DEFAULTS.breakpoints.includes(1536));
});

test('parseArgs: accepts @eN locators for --click, --hover, and --scroll', () => {
  const options = parseArgs(['http://example.com', '--click', '@e1', '--hover', '@e2', '--scroll', '@e3']);
  assert.equal(options.actions.length, 3);
  assert.deepEqual(options.actions[0], { type: 'click', value: '@e1', selector: '@e1' });
  assert.deepEqual(options.actions[1], { type: 'hover', value: '@e2', selector: '@e2' });
  assert.deepEqual(options.actions[2], { type: 'scroll', value: '@e3' });
});

test('parseArgs: accepts --interactive-scope flag', () => {
  const options = parseArgs(['http://example.com', '--interactive-scope', '#settings-modal']);
  assert.equal(options.interactiveScope, '#settings-modal');
});

test('parseArgs: rejects malformed ref syntax (e.g. @e, @e-2, @invalid)', () => {
  assert.throws(() => parseArgs(['http://example.com', '--click', '@e']), /Invalid element ref/);
  assert.throws(() => parseArgs(['http://example.com', '--hover', '@e-2']), /Invalid element ref/);
  assert.throws(() => parseArgs(['http://example.com', '--scroll', '@invalid']), /Invalid element ref/);
});

test('parseArgs: accepts bare element refs like e1, e2 and normalizes to @eN', () => {
  const options = parseArgs(['http://example.com', '--click', 'e1', '--hover', 'e2', '--scroll', 'e3']);
  assert.equal(options.actions[0].value, '@e1');
  assert.equal(options.actions[1].value, '@e2');
  assert.equal(options.actions[2].value, '@e3');
});

test('parseArgs: rejects flag names passed as action locator values', () => {
  assert.throws(
    () => parseArgs(['http://example.com', '--click', '--temp']),
    /expects a selector or @eN locator, received flag: --temp/,
  );
});

test('parseArgs: accepts --depth flag and --no-max-output', () => {
  const o1 = parseArgs(['http://example.com', '--depth', '3']);
  assert.equal(o1.depth, 3);

  const o2 = parseArgs(['http://example.com', '--no-max-output']);
  assert.equal(o2.maxOutput, 0);

  assert.throws(() => parseArgs(['http://example.com', '--depth', '-1']), /--depth expects an integer/);
});

test('parseArgs: defaults includeCssVars to true and supports --no-css-vars', () => {
  const oDefault = parseArgs(['http://example.com']);
  assert.equal(oDefault.includeCssVars, true);

  const oNoCssVars = parseArgs(['http://example.com', '--no-css-vars']);
  assert.equal(oNoCssVars.includeCssVars, false);

  const oCssVars = parseArgs(['http://example.com', '--css-vars']);
  assert.equal(oCssVars.includeCssVars, true);
});

test('minimalSummary: contains interactive object with total, showing, and ref items', () => {
  const dummyReport = {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'http://example.com', finalUrl: 'http://example.com' },
    run: { id: 'run-1' },
    interactive: {
      items: [
        { ref: '@e1', tag: 'button', role: 'button', accessibleName: 'Submit Form', rendered: true },
        { ref: '@e2', tag: 'a', href: 'https://example.com/docs', name: 'Docs', rendered: true },
      ],
    },
  };
  const summary = minimalSummary(dummyReport);
  assert.ok(summary.interactive);
  assert.equal(summary.interactive.total, 2);
  assert.equal(summary.interactive.showing, 2);
  assert.equal(summary.interactive.items[0].ref, '@e1');
  assert.equal(summary.interactive.items[0].tag, 'button');
  assert.equal(summary.interactive.items[1].ref, '@e2');
  assert.equal(summary.interactive.items[1].tag, 'a');
});

test('minimalSummary: respects the 6 KB hard token budget ceiling', () => {
  const items = [];
  for (let i = 1; i <= 60; i++) {
    items.push({
      ref: `@e${i}`,
      tag: 'button',
      role: 'button',
      accessibleName: `Very long descriptive button text that consumes context budget item number ${i}`,
      rendered: true,
    });
  }
  const dummyReport = {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'http://example.com', finalUrl: 'http://example.com' },
    run: { id: 'run-budget-test' },
    interactive: { items },
  };
  const summary = minimalSummary(dummyReport);
  const jsonStr = JSON.stringify(summary);
  assert.ok(jsonStr.length < 6000, `Summary length ${jsonStr.length} exceeded 6000 bytes`);
  assert.equal(summary.interactive.total, 60);
});

test('focusReport: supports interactive slice', () => {
  const dummyReport = {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'http://example.com' },
    interactive: {
      count: 2,
      items: [{ ref: '@e1', tag: 'button' }, { ref: '@e2', tag: 'a' }],
      truncated: false,
    },
  };
  const slice = focusReport(dummyReport, 'interactive');
  assert.ok(slice.interactive);
  assert.equal(slice.interactive.items.length, 2);
});

test('formatText: renders interactive elements table in plain text summary', () => {
  const dummySummary = {
    ok: true,
    layout: { issueCounts: {} },
    run: { id: 'run-tbl' },
    interactive: {
      total: 30,
      showing: 2,
      items: [
        { ref: '@e1', tag: 'button', role: 'button', name: 'Submit' },
        { ref: '@e2', tag: 'a', name: 'Home' },
      ],
    },
  };
  const text = formatText(dummySummary);
  assert.match(text, /Interactive Elements \(@eN\):/);
  assert.match(text, /@e1\s+button\/button\s+Submit/);
  assert.match(text, /@e2\s+a\s+Home/);
  assert.match(text, /Use '--focus interactive' or 'show run-tbl interactive\.items' to view all 30 elements\./);
});

test('serializeOutput: renders text-mode action status lines (executed, skipped, failed) respecting contentBoundaries and maxOutput', () => {
  const report = {
    ok: false,
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    run: { id: 'run-action-status' },
    interactions: {
      actions: [
        { type: 'click', value: '@e1', target: { name: 'Submit', tag: 'button' }, status: 'performed' },
        { type: 'hover', value: '@e2', target: { name: 'Menu', tag: 'a' }, status: 'skipped', reason: 'covered by modal' },
        { type: 'click', value: '@e3', target: { tag: 'button' }, status: 'failed', error: 'element detached from DOM' },
      ],
    },
  };

  // 1. Text mode renders all three action statuses: ✓ Executed, ⚠ Skipped, and ✗ Failed
  const textOut = serializeOutput(report, { format: 'text' });
  assert.match(textOut, /✓ Executed click on "Submit" \(button\)/);
  assert.match(textOut, /⚠ Skipped hover on "Menu" \(a\): covered by modal/);
  assert.match(textOut, /✗ Failed click on button \(@e3\): element detached from DOM/);

  // 2. Content boundaries wrap action status lines inside the boundary markers
  const boundedOut = serializeOutput(report, { format: 'text', contentBoundaries: true });
  const openMarkerIndex = boundedOut.indexOf('--- AGENTSEYE_PAGE_CONTENT');
  const closeMarkerIndex = boundedOut.indexOf('--- END_AGENTSEYE_PAGE_CONTENT');
  const executedIndex = boundedOut.indexOf('✓ Executed');
  assert.ok(openMarkerIndex !== -1, 'Must include opening boundary');
  assert.ok(closeMarkerIndex !== -1, 'Must include closing boundary');
  assert.ok(executedIndex > openMarkerIndex && executedIndex < closeMarkerIndex, 'Action status lines must be inside content boundaries');

  // 3. maxOutput truncates output including action status lines and appends truncation hint
  const truncatedOut = serializeOutput(report, { format: 'text', maxOutput: 40 });
  assert.ok(truncatedOut.includes('[truncated: showing 40 of'));
  assert.ok(truncatedOut.startsWith(textOut.slice(0, 40)));
});

test('show: respects --include and --exclude without requiring --full', () => {
  const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-show-filter-'));
  const runId = 'test-run-filters';
  const runDir = path.join(testDataDir, 'profiles', 'default', 'sessions', runId);
  fs.mkdirSync(runDir, { recursive: true });

  const mockReport = {
    ok: true,
    schemaVersion: '1.0',
    run: { id: runId },
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    dom: { stats: { elementNodes: 10 } },
    network: { requests: [{ url: 'https://example.com/api' }] },
    console: { entries: [{ text: 'log 1' }] },
    issues: [{ code: 'contrast-low' }],
  };

  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(mockReport), 'utf8');
  const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));

  try {
    const env = { ...process.env, AGENTSEYE_DATA_DIR: testDataDir };

    // 1. show <id> --include dom without --full
    const procInc = spawnSync(
      process.execPath,
      [bundle, 'show', runId, '--include', 'dom'],
      { encoding: 'utf8', env },
    );
    assert.equal(procInc.status, 0, procInc.stderr);
    const resInc = JSON.parse(procInc.stdout);
    assert.ok(resInc.dom, 'dom section should be present');
    assert.equal(resInc.network, undefined, 'network section should be excluded');
    assert.equal(resInc.console, undefined, 'console section should be excluded');

    // 2. show <id> --exclude dom without --full
    const procExc = spawnSync(
      process.execPath,
      [bundle, 'show', runId, '--exclude', 'dom'],
      { encoding: 'utf8', env },
    );
    assert.equal(procExc.status, 0, procExc.stderr);
    const resExc = JSON.parse(procExc.stdout);
    assert.equal(resExc.dom, undefined, 'dom section should be excluded');
    assert.ok(resExc.network, 'network section should be retained');
    assert.ok(resExc.console, 'console section should be retained');
  } finally {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});

test('DR-01: serializeOutput(minimalSummary(...), { format: "text" }) formats string action targets accurately', () => {
  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    interactions: {
      actions: [
        { type: 'click', value: '#menu-button', status: 'performed' },
        { type: 'key', value: 'Escape', status: 'performed' },
        { type: 'scroll', value: 'bottom', status: 'performed' },
      ],
    },
  };

  const summary = minimalSummary(report);
  const textOut = serializeOutput(summary, { format: 'text' });

  assert.match(textOut, /✓ Executed click on #menu-button/);
  assert.match(textOut, /✓ Executed key on key "Escape"/);
  assert.match(textOut, /✓ Executed scroll on scroll bottom/);
  assert.doesNotMatch(textOut, /@ref/);
  assert.doesNotMatch(textOut, /key "unknown"/);
  assert.doesNotMatch(textOut, /scroll view/);
});

test('DR-03: serializeOutput does not emit action status lines when interactions are excluded or in live explore-only runs', () => {
  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    interactions: {
      actions: [{ type: 'click', value: '#btn', status: 'performed' }],
    },
  };

  // 1. Exclude interactions prevents action status lines
  const excludedOut = serializeOutput(report, { format: 'text', exclude: ['interactions'] });
  assert.doesNotMatch(excludedOut, /✓ Executed click/);

  // 2. Live explore-only run (explore: true without explicit actions) does not emit action status lines
  const exploreOnlyOut = serializeOutput(report, { format: 'text', explore: true, actions: [] });
  assert.doesNotMatch(exploreOnlyOut, /✓ Executed click/);

  // 3. show <id> text view without exclude emits action status lines
  const showTextOut = serializeOutput(report, { format: 'text', command: 'show' });
  assert.match(showTextOut, /✓ Executed click on #btn/);
});

test('serializeOutput: --include filtering omits action status lines unless interactions is included', () => {
  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    interactions: {
      actions: [{ type: 'click', value: '#btn', status: 'performed' }],
    },
  };

  const domOnlyOut = serializeOutput(report, { format: 'text', include: ['dom'] });
  assert.doesNotMatch(domOnlyOut, /✓ Executed click/);

  const interactionsIncludedOut = serializeOutput(report, {
    format: 'text',
    include: ['interactions'],
  });
  assert.match(interactionsIncludedOut, /✓ Executed click on #btn/);
});

test('focusReport(console): strips stateful g/y flags and preserves explicit regex case sensitivity', () => {
  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { title: 'Console Filter Test' },
    console: {
      entries: [
        { type: 'log', text: 'API Call 1', args: ['API Call 1'] },
        { type: 'log', text: 'API Call 2', args: ['API Call 2'] },
        { type: 'log', text: 'API Call 3', args: ['API Call 3'] },
        { type: 'error', text: 'api lowercase error', args: ['api lowercase error'] },
      ],
    },
    errors: { uncaught: [] },
    dialogs: { count: 0 },
  };

  const globalRegex = focusReport(report, 'console', { consoleFilter: '/API/g' });
  assert.equal(globalRegex.console.matched, 3, 'g flag must not drop alternating entries');
  assert.equal(globalRegex.console.entries.length, 3);

  const stickyRegex = focusReport(report, 'console', { consoleFilter: '/API/y' });
  assert.equal(stickyRegex.console.matched, 3, 'y flag must not drop entries');

  const caseSensitive = focusReport(report, 'console', { consoleFilter: '/API/' });
  assert.equal(caseSensitive.console.matched, 3, '/API/ without i must stay case-sensitive');

  const explicitInsensitive = focusReport(report, 'console', { consoleFilter: '/API/gi' });
  assert.equal(explicitInsensitive.console.matched, 4, '/API/gi must match all 4 entries');

  const plainText = focusReport(report, 'console', { consoleFilter: 'API' });
  assert.equal(plainText.console.matched, 4, 'Plain substring filter remains case-insensitive');
});


test('parseArgs and focusReport support --network-filter for live and offline show (F6)', () => {
  const parsed = parseArgs(['https://example.com', '--network-filter', '/\\/api\\//gi']);
  assert.equal(parsed.networkFilter, '/\\/api\\//gi');

  assert.throws(
    () => parseArgs(['https://example.com', '--network-filter', '/[unclosed/']),
    { name: 'UsageError' },
  );
  assert.throws(
    () => parseArgs(['https://example.com', '--network-filter', '   ']),
    { name: 'UsageError' },
  );

  const report = {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    run: { id: 'net-filter-run' },
    network: {
      summary: { total: 3, failed: 1, statusClasses: { '2xx': 2, '5xx': 1 }, byType: { Fetch: 2, Stylesheet: 1 }, truncated: false },
      requests: [
        { method: 'GET', url: 'https://example.com/app.css', status: 200, durationMs: 12 },
        { method: 'GET', url: 'https://example.com/api/users', status: 200, durationMs: 30 },
        { method: 'POST', url: 'https://example.com/api/orders', status: 500, durationMs: 45, failed: true },
      ],
      failures: [
        { method: 'POST', url: 'https://example.com/api/orders', status: 500, durationMs: 45, failed: true },
      ],
      slowest: [
        { method: 'POST', url: 'https://example.com/api/orders', status: 500, durationMs: 45, failed: true },
        { method: 'GET', url: 'https://example.com/api/users', status: 200, durationMs: 30 },
      ],
    },
    errors: { uncaught: [], logErrors: [] },
    dialogs: [],
  };

  const regexFiltered = focusReport(report, 'network', { networkFilter: '/\\/api\\//g' });
  assert.equal(regexFiltered.network.filter, '/\\/api\\//g');
  assert.equal(regexFiltered.network.total, 3);
  assert.equal(regexFiltered.network.matched, 2);
  assert.equal(regexFiltered.network.requests.length, 2);
  assert.equal(regexFiltered.network.failures.length, 1);

  const subFiltered = focusReport(report, 'network', { networkFilter: 'orders', compact: true });
  assert.equal(subFiltered.network.matched, 1);
  assert.equal(subFiltered.network.requests, undefined, 'compact mode must omit requests array');

  const textOut = formatText(regexFiltered);
  assert.match(textOut, /Filter: "\/\\\/api\\\/\/g" \(matched=2\/3\)/);
  assert.match(textOut, /POST \[500\] https:\/\/example\.com\/api\/orders/);
});

test('CLI show and invalid --network-filter exit codes (F6)', () => {
  const cliPath = path.resolve('dist/agentsEye.mjs');
  const bad = spawnSync(
    process.execPath,
    [cliPath, 'https://example.com', '--network-filter', '/(bad/'],
    { encoding: 'utf8' },
  );
  assert.equal(bad.status, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-f6-show-'));
  try {
    const runId = '2026-12-06T00-00-00-000Z-example-com-f6test';
    const runDir = path.join(tmpDir, 'profiles', 'default', 'sessions', runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'report.json'),
      JSON.stringify({
        ok: true,
        schemaVersion: '1.0',
        target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com' },
        run: { id: runId, directory: runDir, report: path.join(runDir, 'report.json') },
        network: {
          summary: { total: 2, failed: 0 },
          requests: [
            { method: 'GET', url: 'https://example.com/api/v1/health', status: 200 },
            { method: 'GET', url: 'https://example.com/main.css', status: 200 },
          ],
          failures: [],
          slowest: [],
        },
        errors: { uncaught: [], logErrors: [] },
        dialogs: [],
      }),
    );
    const res = spawnSync(
      process.execPath,
      [cliPath, 'show', runId, 'network', '--network-filter', '/\\.css$/i'],
      {
        encoding: 'utf8',
        env: { ...process.env, AGENTSEYE_DATA_DIR: tmpDir },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.network.matched, 1);
    assert.equal(parsed.network.requests[0].url, 'https://example.com/main.css');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('diffReports compares network failures, normalizes URLs, and formatText emits compact diff (F2)', async () => {
  const { diffReports } = await import('../../dist/agentsEye.mjs');
  const before = {
    run: { id: 'before-1' },
    dom: {
      tree: {
        tag: 'div',
        id: 'app',
        children: [{ tag: 'p', id: 'keep', rect: { viewport: { left: 0, top: 0, width: 100, height: 20 } }, styles: { color: 'black' } }],
      },
    },
    network: {
      failures: [
        { method: 'GET', url: 'https://example.com/api/old?ts=111', status: 500 },
        { method: 'get', url: 'https://example.com/api/still?ts=1', status: 404 },
      ],
    },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
  };
  const after = {
    run: { id: 'after-1' },
    dom: {
      tree: {
        tag: 'div',
        id: 'app',
        children: [
          { tag: 'p', id: 'keep', rect: { viewport: { left: 0, top: 0, width: 100, height: 20 } }, styles: { color: 'black' } },
          { tag: 'span', id: 'added-node' },
        ],
      },
    },
    network: {
      failures: [
        { method: 'GET', url: 'https://example.com/api/still?ts=2', status: 404 },
        { method: 'POST', url: 'https://example.com/api/new?token=abc', status: 422 },
      ],
    },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
  };

  const diff = diffReports(before, after);
  assert.equal(diff.summary.newErrors, 0);
  assert.equal(diff.summary.newIssues, 0);
  assert.equal(diff.summary.unchanged, 2);
  assert.equal(diff.summary.newNetworkFailures, 1);
  assert.equal(diff.summary.resolvedNetworkFailures, 1);
  assert.equal(diff.newNetworkFailures[0].url, 'https://example.com/api/new');
  assert.equal(diff.newNetworkFailures[0].status, 422);
  assert.equal(diff.resolvedNetworkFailures[0].url, 'https://example.com/api/old');

  const text = formatText(diff);
  assert.match(text, /2 additions, 1 removals, 2 unchanged/);
  assert.match(text, /\+ \[network\] POST https:\/\/example\.com\/api\/new \[422\]/);
  assert.match(text, /- \[network\] GET https:\/\/example\.com\/api\/old \[500\]/);
  assert.match(text, /\+ .*#added-node|added-node/);
});


test('minimalSummary surfaces run.screenshot for retained runs and omits it for private/ephemeral (F7)', () => {
  const retainedReport = {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/' },
    run: {
      id: 'retained-1',
      directory: '/tmp/retained-1',
      report: '/tmp/retained-1/report.json',
      retention: 'retained',
    },
    screenshots: [{ path: '/tmp/retained-1/viewport-375x667.png' }],
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dialogs: [],
  };
  const retainedSummary = minimalSummary(retainedReport);
  assert.equal(retainedSummary.run.screenshot, '/tmp/retained-1/viewport-375x667.png');
  assert.match(formatText(retainedSummary), /Screenshot: \/tmp\/retained-1\/viewport-375x667\.png/);

  const ephemeralReport = {
    ...retainedReport,
    run: { ...retainedReport.run, retention: 'ephemeral', screenshot: '/tmp/retained-1/viewport-375x667.png' },
  };
  const ephemeralSummary = minimalSummary(ephemeralReport);
  assert.equal(ephemeralSummary.run.screenshot, undefined);
  assert.doesNotMatch(formatText(ephemeralSummary), /^Screenshot:/m);

  const privateReport = {
    ...retainedReport,
    run: { ...retainedReport.run, retention: 'private', browserMode: 'private' },
  };
  const privateSummary = minimalSummary(privateReport);
  assert.equal(privateSummary.run.screenshot, undefined);
  assert.doesNotMatch(formatText(privateSummary), /^Screenshot:/m);
});
