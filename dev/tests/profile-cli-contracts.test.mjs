import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatText, inspectPage, minimalSummary, outputView, parseArgs, performInteractions, validateResolvedHostname } from '../../dist/agentsEye.mjs';

const bundle = fileURLToPath(new URL('../../dist/agentsEye.mjs', import.meta.url));

// CDP is the external protocol boundary; this fixture opens no browser or profile.
function cdpFixture(url) {
  const listeners = new Map();
  const sent = [];
  return {
    sent,
    on(method, handler) {
      listeners.set(method, handler);
      return () => listeners.delete(method);
    },
    async send(method, params = {}) {
      sent.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url } } };
      if (method === 'Page.navigate') {
        listeners.get('Page.loadEventFired')?.({});
        return { frameId: 'main' };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: params.expression === 'location.href' ? url : {
          page: { url, title: 'Report options fixture' },
          dom: { stats: { elementNodes: 1 }, truncated: false },
          interactive: { count: 0, items: [], truncated: false },
          issues: [], warnings: [],
        } } };
      }
      return {};
    },
  };
}

function reportFixture(retention = 'retained') {
  return {
    ok: true,
    schemaVersion: '1.0',
    target: { requestedUrl: 'http://127.0.0.1/', finalUrl: 'http://127.0.0.1/', title: 'Output fixture' },
    run: {
      id: 'profile-output', directory: '/fixture/profile-output',
      report: '/fixture/profile-output/report.json', dom: '/fixture/profile-output/dom.json',
      profileId: 'profile-fixture', sessionId: 'profile-output', retention,
      browserMode: retention === 'private' ? 'private' : 'managed',
    },
    environment: { viewport: { width: 375, height: 667, dpr: 1, mobile: true } },
    page: { metrics: {}, scrollLock: {} },
    dom: { stats: { elementNodes: 1 }, truncated: false },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dialogs: [],
    interactive: { items: Array.from({ length: 20 }, (_, index) => ({
      ref: `@e${index + 1}`, tag: 'button', accessibleName: `Control ${index + 1}`, rendered: true,
    })) },
  };
}

test('CLI rejects managed mode combined with private state or explicit CDP', () => {
  for (const flags of [
    ['--managed', '--private'],
    ['--private', '--managed'],
    ['--managed', '--incognito'],
    ['--incognito', '--managed'],
    ['--managed', '--cdp', 'http://127.0.0.1:9222'],
    ['--cdp', 'http://127.0.0.1:9222', '--managed'],
  ]) {
    assert.throws(
      () => parseArgs(['http://127.0.0.1/', ...flags]),
      { exitCode: 2, message: /--managed/ },
      flags.join(' '),
    );
  }
});

test('Offline commands reject browser modes without changing report-retention flags', () => {
  for (const [command, args] of [
    ['runs', ['runs']],
    ['show', ['show', 'saved-one']],
    ['diff', ['diff', 'saved-one', 'saved-two']],
    ['diff', ['--diff', 'saved-one', 'saved-two']],
    ['clean', ['clean', 'saved-one']],
    ['clean', ['clean', '--all']],
    ['clean', ['clean', '--older-than', '1h']],
  ]) {
    for (const flag of ['--private', '--incognito', '--managed']) {
      assert.throws(
        () => parseArgs([...args, flag]),
        { exitCode: 2, message: /only.*inspect/i },
        `${args.join(' ')} ${flag}`,
      );
    }
    const retained = parseArgs([...args, '--temp', '--ephemeral']);
    assert.equal(retained.command, command);
    assert.equal(retained.temp, true);
    assert.equal(retained.ephemeral, true);
  }
});

test('Help and version bypass inspection-mode contradictions without allowing private exports', () => {
  for (const flag of ['--help', '--version']) {
    const options = parseArgs([
      flag, 'clean', '--all', '--managed', '--private',
      '--cdp', 'http://127.0.0.1:9222', '--out', 'not-written.json',
      '--screenshot', 'not-written.png',
    ]);
    assert.equal(options[flag.slice(2)], true);
  }
  for (const mode of ['--private', '--incognito']) {
    for (const flag of ['--out', '--screenshot']) {
      assert.throws(
        () => parseArgs(['http://127.0.0.1/', mode, flag, 'not-written']),
        { exitCode: 2, message: /does not allow.*--out.*--screenshot/ },
      );
    }
  }
});

test('CLI help describes browser ownership and report retention accurately', () => {
  const result = spawnSync(process.execPath, [bundle, '--help'], {
    encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const help = result.stdout.replace(/\s+/g, ' ');
  assert.match(help, /node agentsEye\.mjs runs/);
  assert.match(help, /authorized personal loopback browser WebSockets.*persistent managed profile/i);
  assert.match(help, /new background tab.*existing\/active tabs.*untouched/i);
  assert.match(help, /cookies\/localStorage.*not.*sessionStorage\/in-memory/i);
  assert.match(help, /closed\/unconfigured personal browsers.*not.*launched/i);
  assert.match(help, /fixed user storage outside Git/i);
  assert.match(help, /runs.*folders.*exact IDs/i);
  assert.match(help, /best-effort.*success.*error.*catchable signals/i);
  assert.match(help, /forced exits.*locks.*may leave data/i);
  assert.match(help, /stdout.*transcripts remain/i);
  assert.match(help, /not secure erasure/i);
  assert.doesNotMatch(help, /(?:default.*|instead of )\.agentsEye\/runs\//i);

  const entries = result.stdout.split(/\r?\n(?= {2}\S)/);
  for (const [flag, meanings] of [
    ['--managed', [/skip.*personal discovery/i, /cannot combine.*--private.*--cdp/i]],
    ['--private, --incognito', [
      /empty owned profile.*isolated.*--cdp.*context/i,
      /in-memory reports/i, /no saved JSON\/DOM/i, /no auto screenshots/i,
      /no --out\/--screenshot/i, /no later show\/diff/i,
    ]],
    ['--cdp', [/isolated incognito context\/tab/i, /not existing authenticated tabs/i]],
    ['--browser-arg', [/newly launched Chromium only/i, /not used with --cdp or reused browsers/i]],
    ['--headed', [/--managed --headed/, /newly launched managed browser running for login/i]],
    ['--temp', [/retained reports.*OS temporary directory/i, /not browser state/i]],
    ['--ephemeral', [/owned report deletion.*after output/i, /not browser-state cleanup/i, /no later show\/diff/i]],
  ]) {
    const entry = entries.find((text) => text.startsWith(`  ${flag} `)) ?? '';
    for (const meaning of meanings) assert.match(entry.replace(/\s+/g, ' '), meaning, flag);
  }
});

test('Public reports describe explicit mode booleans without runtime handles or secrets', async () => {
  for (const [flags, expected] of [
    [[], { private: false, managed: false, temp: false, ephemeral: false }],
    [['--managed', '--ephemeral'], { private: false, managed: true, temp: false, ephemeral: true }],
    [[
      '--private', '--temp', '--cdp', 'http://fixture:option-secret@127.0.0.1:9222',
    ], { private: true, managed: false, temp: true, ephemeral: true }],
  ]) {
    const options = parseArgs([
      'http://127.0.0.1/?token=option-secret', ...flags,
      '--quiet', '--wait-ms', '0', '--no-network-idle',
      '--header', 'Authorization: Bearer option-secret', '--user-agent', 'option-secret',
    ]);
    options.signal = new AbortController().signal;
    options.artifactDirectory = 'artifact-not-serialized';
    const report = await inspectPage(cdpFixture(options.url), options);
    assert.equal(report.ok, true);
    const reported = report.meta.options;
    assert.deepEqual({
      private: reported.private, managed: reported.managed,
      temp: reported.temp, ephemeral: reported.ephemeral,
    }, expected);
    assert.equal(Object.hasOwn(reported, 'signal'), false);
    assert.equal(Object.hasOwn(reported, 'artifactDirectory'), false);
    assert.deepEqual(reported.headers, ['Authorization']);
    assert.equal(reported.cdp, options.cdp ? '[external-cdp]' : null);
    assert.doesNotMatch(JSON.stringify(reported), /option-secret|artifact-not-serialized/);
  }
});

test('Public reports identify the acquired browser profile without requiring new metadata on legacy callers', async () => {
  const options = parseArgs(['http://127.0.0.1/', '--quiet', '--wait-ms', '0', '--no-network-idle']);
  const browserInfo = {
    browserMode: 'managed', profileId: 'managed-fixture', profileDirectory: '/fixture/browser-state',
  };
  const report = await inspectPage(cdpFixture(options.url), options, browserInfo);
  assert.equal(report.environment.profileId, 'managed-fixture');
  assert.equal(report.environment.browserMode, 'managed');
  assert.equal(report.environment.profileDirectory, '/fixture/browser-state');
  const legacy = await inspectPage(cdpFixture(options.url), options);
  assert.equal(legacy.environment.profileId, null);
  assert.equal(legacy.environment.browserMode, null);
  assert.equal(legacy.environment.profileDirectory, null);
});

test('Shared browser modes skip renderer-global timezone and locale emulation while isolated modes apply them', async () => {
  const options = parseArgs([
    'http://127.0.0.1/', '--quiet', '--wait-ms', '0', '--no-network-idle',
    '--timezone', 'Asia/Tehran', '--locale', 'fa-IR',
  ]);
  const sharedCdp = cdpFixture(options.url);
  const sharedReport = await inspectPage(sharedCdp, options, {
    browserMode: 'managed', profileId: 'managed-fixture', profileDirectory: '/fixture/browser-state',
  });
  assert.equal(sharedCdp.sent.some(cmd => cmd.method === 'Emulation.setTimezoneOverride'), false);
  assert.equal(sharedCdp.sent.some(cmd => cmd.method === 'Emulation.setLocaleOverride'), false);
  assert.equal(sharedReport.environment.timezone, null);
  assert.equal(sharedReport.environment.locale, null);
  assert.equal(sharedReport.meta.options.timezone, 'Asia/Tehran');
  assert.equal(sharedReport.meta.options.locale, 'fa-IR');
  assert.ok(sharedReport.warnings.some(w => /timezone.*shared/i.test(w)));
  assert.ok(sharedReport.warnings.some(w => /locale.*shared/i.test(w)));

  const isolatedCdp = cdpFixture(options.url);
  const isolatedReport = await inspectPage(isolatedCdp, options, {
    browserMode: 'private',
  });
  assert.equal(isolatedCdp.sent.some(cmd => cmd.method === 'Emulation.setTimezoneOverride'), true);
  assert.equal(isolatedCdp.sent.some(cmd => cmd.method === 'Emulation.setLocaleOverride'), true);
  assert.equal(isolatedReport.environment.timezone, 'Asia/Tehran');
  assert.equal(isolatedReport.environment.locale, 'fa-IR');
  assert.ok(!isolatedReport.warnings.some(w => /skipped in shared/i.test(w)));
});

test('Cancellation during target verification prevents subsequent mouse press while keeping cleanup unabortable', async () => {
  const controller = new AbortController();
  const sent = [];
  const listeners = new Map();
  const cdp = {
    sent,
    on(method, handler) {
      listeners.set(method, handler);
      return () => listeners.delete(method);
    },
    async send(method, params = {}, options = {}) {
      sent.push({ method, params, options });
      if (method === 'Runtime.evaluate') {
        const expr = params.expression || '';
        if (expr.includes('"op":"snapshot"')) {
          return { result: { value: { docId: 'doc1', viewport: { width: 800, height: 600 }, nodes: [] } } };
        }
        if (expr.includes('"op":"target"')) {
          return { result: { value: { docId: 'doc1', target: { id: 1 }, point: { x: 50, y: 50 } } } };
        }
        if (expr.includes('"op":"verify"')) {
          controller.abort(new Error('Aborted during verify'));
          return { result: { value: { docId: 'doc1', target: { id: 1 }, point: { x: 50, y: 50 } } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const options = {
    actions: [{ type: 'click', value: '@e1' }],
    signal: controller.signal,
    timeoutMs: 1000,
  };
  await assert.rejects(
    async () => performInteractions(cdp, options, { interactive: { items: [] } }),
    /Aborted during verify/
  );
  assert.equal(sent.some(cmd => cmd.method === 'Input.dispatchMouseEvent' && cmd.params.type === 'mousePressed'), false);
  assert.equal(sent.some(cmd => cmd.method === 'Input.dispatchMouseEvent' && cmd.params.type === 'mouseMoved'), true);
  assert.equal(sent.some(cmd => cmd.method === 'Runtime.evaluate' && cmd.params.expression?.includes('__agentsEyeRefsV1')), true);
});

test('DNS validation aborts promptly with signal, disposes listener, and tolerates late lookup settlement', async () => {
  const controller = new AbortController();
  let rejectLookup;
  const slowLookup = () => new Promise((_, reject) => {
    rejectLookup = reject;
  });
  const promise = validateResolvedHostname('example.test', {
    lookup: slowLookup,
    timeoutMs: 5000,
    signal: controller.signal,
  });
  controller.abort(new Error('DNS check aborted'));
  await assert.rejects(promise, /DNS check aborted/);
  // Late settlement of the non-cancellable underlying lookup must not throw an unhandled rejection
  rejectLookup(new Error('getaddrinfo ENOTFOUND late'));
});

test('Private summaries say reports are not saved even when the telemetry budget is exceeded', () => {
  const normal = reportFixture('private');
  const noisy = reportFixture('private');
  noisy.dom.selector = '#large-fixture';
  noisy.dom.tree = { tag: 'div', ownText: 'x'.repeat(7000) };
  for (const report of [normal, noisy]) {
    const summary = minimalSummary(report);
    assert.match(summary.details, /private.*NOT saved.*no later show or diff/i);
    assert.match(summary.details, /--focus/);
    assert.doesNotMatch(summary.details, /run\.report|use show/i);
    assert.deepEqual(summary.run, report.run, 'Paths remain backward-compatible metadata');
  }
});

test('Private text views keep rerun guidance without promising saved queries', () => {
  const report = reportFixture('private');
  const summary = minimalSummary(report);
  for (const [view, options] of [
    [summary, {}],
    [report, {}],
    [outputView(report, { focus: 'interactive' }), {}],
    [outputView(report, { focus: 'interactive', compact: true }), { compact: true }],
    [outputView(report, { query: 'target.title' }), {}],
  ]) {
    const text = formatText(view, options);
    assert.match(text, /private.*NOT saved.*no later show or diff/i);
    assert.equal((text.match(/NOT saved/g) ?? []).length, 1, 'One retention notice per view');
    assert.doesNotMatch(text, /run\.report|show profile-output|\/fixture\/profile-output/);
  }
  assert.match(formatText(summary), /Re-run.*--focus interactive/i);
});

test('Ephemeral views warn about report deletion while retained views keep saved-query guidance', () => {
  for (const noisy of [false, true]) {
    const report = reportFixture('ephemeral');
    if (noisy) {
      report.dom.selector = '#large-fixture';
      report.dom.tree = { tag: 'div', ownText: 'x'.repeat(7000) };
    }
    const summary = minimalSummary(report);
    assert.match(summary.details, /ephemeral.*scheduled for deletion.*no later show or diff/i);
    assert.doesNotMatch(summary.details, /run\.report|use show/i);
    for (const [view, options] of [
      [summary, {}],
      [report, {}],
      [outputView(report, { focus: 'interactive' }), {}],
      [outputView(report, { focus: 'interactive', compact: true }), { compact: true }],
      [outputView(report, { query: 'target.title' }), {}],
    ]) {
      const text = formatText(view, options);
      assert.match(text, /ephemeral.*scheduled for deletion.*no later show or diff/i);
      assert.doesNotMatch(text, /run\.report|show profile-output|\/fixture\/profile-output/);
    }
  }
  const retained = minimalSummary(reportFixture());
  assert.equal(retained.details, undefined);
  assert.match(formatText(retained), /show profile-output interactive\.items/);
});
