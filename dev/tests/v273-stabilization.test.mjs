import test from 'node:test';
import assert from 'node:assert/strict';
import {
  redactReport,
  inPageInteractionProbe,
  interactionSafety,
  diffInteractiveSnapshots,
  formatInteractiveTreeText,
  formatInteractiveDeltaText,
  detectAuthStatus,
  minimalSummary,
  truncateOutput,
  SCHEMA_VERSION,
} from '../../dist/agentsEye.mjs';

// ============================================================================
// Task 1: Token Hygiene & Redaction
// ============================================================================

test('Task 1: redactReport preserves documentToken and navigationToken even with Luhn-valid digits while redacting card numbers elsewhere', () => {
  const luhnDocToken = '1710000000000:4111111111111111';
  const luhnNavToken = '4111111111111111';
  const report = {
    ok: true,
    documentToken: luhnDocToken,
    navigationToken: luhnNavToken,
    interactions: {
      context: {
        documentToken: luhnDocToken,
        navigationToken: luhnNavToken,
      },
      before: {
        documentToken: luhnDocToken,
        navigationToken: luhnNavToken,
      },
    },
    notes: ['Payment card 4111 1111 1111 1111 should be masked'],
    warnings: ['Raw card 4111111111111111 leaked in warning'],
    dom: {
      tree: {
        tag: 'p',
        ownText: 'Card: 4111-1111-1111-1111',
      },
    },
  };

  for (const mode of ['sensitive', 'all']) {
    const redacted = redactReport(report, mode);
    assert.equal(redacted.documentToken, luhnDocToken, `top-level documentToken preserved (${mode})`);
    assert.equal(redacted.navigationToken, luhnNavToken, `top-level navigationToken preserved (${mode})`);
    assert.equal(
      redacted.interactions.context.documentToken,
      luhnDocToken,
      `nested documentToken preserved (${mode})`,
    );
    assert.equal(
      redacted.interactions.context.navigationToken,
      luhnNavToken,
      `nested navigationToken preserved (${mode})`,
    );
    assert.equal(
      redacted.interactions.before.documentToken,
      luhnDocToken,
      `before.documentToken preserved (${mode})`,
    );

    assert.doesNotMatch(redacted.notes[0], /4111/);
    assert.ok(redacted.notes[0].includes('[REDACTED:CARD]'));
    assert.doesNotMatch(redacted.warnings[0], /4111/);
    assert.ok(redacted.warnings[0].includes('[REDACTED:CARD]'));
    assert.doesNotMatch(redacted.dom.tree.ownText, /4111/);
    assert.ok(redacted.dom.tree.ownText.includes('[REDACTED:CARD]'));
  }
});

test('Task 1: inPageInteractionProbe generates base-36 doc_ token without 13-19 consecutive digits', () => {
  const prevDoc = globalThis.document;
  const prevLocation = globalThis.location;
  const prevSlot = Object.getOwnPropertyDescriptor(globalThis, '__agentsEyeInteractionsV1');

  const mockDocument = { querySelectorAll: () => [] };
  const mockLocation = {
    href: 'https://example.com/app/dashboard',
    origin: 'https://example.com',
    pathname: '/app/dashboard',
  };

  try {
    delete globalThis.__agentsEyeInteractionsV1;
    globalThis.document = mockDocument;
    globalThis.location = mockLocation;

    const ctx = inPageInteractionProbe({ op: 'context' }, interactionSafety);
    assert.equal(typeof ctx.documentToken, 'string');
    assert.match(ctx.documentToken, /^doc_[0-9a-z]+_[0-9a-z]+$/);
    assert.doesNotMatch(
      ctx.documentToken,
      /\d{13,19}/,
      'documentToken must not contain 13-19 consecutive digits',
    );

    const redacted = redactReport({ interactions: { context: ctx } }, 'sensitive');
    assert.equal(redacted.interactions.context.documentToken, ctx.documentToken);
  } finally {
    delete globalThis.__agentsEyeInteractionsV1;
    if (prevSlot) {
      Object.defineProperty(globalThis, '__agentsEyeInteractionsV1', prevSlot);
    }
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
  }
});

// ============================================================================
// Task 2: --delta Ref-Shift Churn & Skipped Actions
// ============================================================================

test('Task 2: diffInteractiveSnapshots avoids ref-shift churn when 3 items are inserted at top of 120-item snapshot', () => {
  const makeItem = (idx, id, name) => ({
    ref: `@e${idx}`,
    tag: 'button',
    role: 'button',
    name,
    cssPath: `#item-${id}`,
    depth: 0,
  });

  const beforeItems = Array.from({ length: 120 }, (_, i) =>
    makeItem(i + 1, `orig-${i + 1}`, `Action Item ${i + 1}`),
  );
  const inserted = [
    makeItem(1, 'new-1', 'Banner Dismiss'),
    makeItem(2, 'new-2', 'Banner Details'),
    makeItem(3, 'new-3', 'Banner Accept'),
  ];
  const afterItems = [
    ...inserted,
    ...beforeItems.map((item, i) => ({ ...item, ref: `@e${i + 4}` })),
  ];

  const beforeTree = formatInteractiveTreeText(beforeItems, { compact: true });
  const afterTree = formatInteractiveTreeText(afterItems, { compact: true });

  const delta = diffInteractiveSnapshots(beforeItems, afterItems, beforeTree, afterTree);

  assert.equal(delta.kind, 'delta');
  assert.equal(delta.changed, true);
  assert.equal(delta.additions, 3);
  assert.equal(delta.removals, 0);
  assert.equal(delta.replacements, 0);
  assert.equal(delta.unchanged, 120);
  assert.equal(delta.changes.length, 3);
  assert.deepEqual(
    delta.changes.map((c) => c.name),
    ['Banner Dismiss', 'Banner Details', 'Banner Accept'],
  );

  const diffLines = delta.diff.split('\n').filter(Boolean);
  const addedLines = diffLines.filter((l) => l.startsWith('+ '));
  const removedLines = diffLines.filter((l) => l.startsWith('- '));

  assert.equal(addedLines.length, 3, 'Only the 3 inserted items should appear as + lines');
  assert.equal(removedLines.length, 0, 'Renumbered unchanged items must not emit - churn lines');
  assert.ok(diffLines.length <= 25, `Expected compact diff <= 25 lines, got ${diffLines.length}`);
  assert.ok(delta.diff.length < 2000, `Expected compact diff < 2000 chars, got ${delta.diff.length}`);
  for (const item of inserted) {
    assert.ok(delta.diff.includes(item.name), `Diff must include inserted item "${item.name}"`);
  }
});

test('Task 2: diffInteractiveSnapshots caps very large unified diffs well below 12000 chars', () => {
  const beforeItems = [
    { ref: '@e1', tag: 'button', role: 'button', name: 'Existing Control', cssPath: '#existing' },
  ];
  const afterItems = [
    ...beforeItems,
    ...Array.from({ length: 120 }, (_, i) => ({
      ref: `@e${i + 2}`,
      tag: 'button',
      role: 'button',
      name: `Dynamically Loaded Option ${i + 1}`,
      cssPath: `#opt-${i + 1}`,
    })),
  ];

  const beforeTree = formatInteractiveTreeText(beforeItems, { compact: true });
  const afterTree = formatInteractiveTreeText(afterItems, { compact: true });
  const delta = diffInteractiveSnapshots(beforeItems, afterItems, beforeTree, afterTree);

  assert.equal(delta.kind, 'delta');
  assert.equal(delta.additions, 120);
  assert.ok(delta.diff.length < 12000, `Expected capped diff < 12000 chars, got ${delta.diff.length}`);
  assert.match(delta.diff, /omitted/i, 'Capped diff should indicate omitted lines');
});

test('Task 2: formatInteractiveDeltaText renders Actions summary with status and reason', () => {
  const text = formatInteractiveDeltaText({
    runId: '2026-12-08-example-123456',
    kind: 'unchanged',
    changed: false,
    additions: 0,
    removals: 0,
    replacements: 0,
    unchanged: 14,
    actions: [
      {
        type: 'click',
        target: '@e1',
        status: 'skipped',
        reason: 'Links and navigation controls are never clicked',
      },
      {
        type: 'click',
        target: '@e5',
        status: 'performed',
      },
    ],
    diff: '',
  });

  assert.ok(text.includes('  Run ID: 2026-12-08-example-123456'), 'Output must include Run ID line');
  assert.ok(text.includes('Actions:'), 'Output must include Actions: section');
  assert.match(text, /click\s+@e1:\s+skipped\s+\(Links and navigation controls are never clicked\)/);
  assert.match(text, /click\s+@e5:\s+performed/);

  const withoutId = formatInteractiveDeltaText({
    kind: 'unchanged',
    changed: false,
    additions: 0,
    removals: 0,
    unchanged: 1,
  });
  assert.ok(!withoutId.includes('Run ID:'), 'Output must omit Run ID when absent');
});

// ============================================================================
// Task 3: Auth Heuristic Precision
// ============================================================================

test('Task 3: detectAuthStatus does not treat anonymous/public cookies or storage keys as authenticated', () => {
  const nonAuthKeys = [
    'CentralAuthAnon',
    'mwuser-sessionId',
    'session_start',
    'analytics_session',
    'csrf_token',
    'theme_pref',
  ];

  for (const name of nonAuthKeys) {
    const cookieRes = detectAuthStatus({
      targetUrl: new URL('https://example.org/wiki/Article'),
      finalUrl: 'https://example.org/wiki/Article',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {
        entries: [{ name, value: 'non-trivial-public-value-123456' }],
      },
    });
    assert.notEqual(
      cookieRes.status,
      'authenticated',
      `Public/anonymous cookie "${name}" must not trigger authenticated`,
    );

    const localRes = detectAuthStatus({
      targetUrl: new URL('https://example.org/wiki/Article'),
      finalUrl: 'https://example.org/wiki/Article',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key: name, value: 'non-trivial-public-value-123456' }] },
          sessionStorage: { entries: [] },
        },
      },
      cookies: { entries: [] },
    });
    assert.notEqual(
      localRes.status,
      'authenticated',
      `Public/anonymous localStorage key "${name}" must not trigger authenticated`,
    );

    const sessionRes = detectAuthStatus({
      targetUrl: new URL('https://example.org/wiki/Article'),
      finalUrl: 'https://example.org/wiki/Article',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [] },
          sessionStorage: { entries: [{ key: name, value: 'non-trivial-public-value-123456' }] },
        },
      },
      cookies: { entries: [] },
    });
    assert.notEqual(
      sessionRes.status,
      'authenticated',
      `Public/anonymous sessionStorage key "${name}" must not trigger authenticated`,
    );
  }
});

test('Task 3: detectAuthStatus ignores short or falsy values even on auth-like keys', () => {
  const falsyStorageValues = ['false', '0', 'null', 'undefined', 'guest', 'anon', '{}', '[]', 'abc'];
  for (const value of falsyStorageValues) {
    const res = detectAuthStatus({
      targetUrl: new URL('https://example.com/app'),
      finalUrl: 'https://example.com/app',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: { entries: [{ key: 'access_token', value }] },
          sessionStorage: { entries: [] },
        },
      },
      cookies: { entries: [] },
    });
    assert.notEqual(
      res.status,
      'authenticated',
      `Short/falsy localStorage value "${value}" must not trigger authenticated`,
    );
  }

  const falsyCookieValues = ['false', '0', 'null', 'deleted', 'guest', 'anon', 'ab'];
  for (const value of falsyCookieValues) {
    const res = detectAuthStatus({
      targetUrl: new URL('https://example.com/app'),
      finalUrl: 'https://example.com/app',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {
        entries: [{ name: 'session_id', value }],
      },
    });
    assert.notEqual(
      res.status,
      'authenticated',
      `Short/falsy cookie value "${value}" must not trigger authenticated`,
    );
  }
});

test('Task 3: detectAuthStatus detects genuine auth cookies and storage tokens with non-trivial values', () => {
  const cookieNames = ['access_token', 'session_id', 'PHPSESSID', 'jwt', 'auth_token'];
  for (const name of cookieNames) {
    const res = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {},
      cookies: {
        entries: [{ name, value: 'sess_9a8b7c6d5e4f3a2b1c' }],
      },
    });
    assert.equal(res.status, 'authenticated', `Genuine auth cookie "${name}" must trigger authenticated`);
  }

  const storageKeys = ['access_token', 'session_id', 'jwt', 'auth_token'];
  for (const key of storageKeys) {
    const res = detectAuthStatus({
      targetUrl: new URL('https://example.com/dashboard'),
      finalUrl: 'https://example.com/dashboard',
      httpStatus: 200,
      networkEntries: [],
      probe: {
        storage: {
          localStorage: {
            entries: [{ key, value: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature' }],
          },
          sessionStorage: { entries: [] },
        },
      },
      cookies: { entries: [] },
    });
    assert.equal(
      res.status,
      'authenticated',
      `Genuine auth localStorage key "${key}" must trigger authenticated`,
    );
  }
});

// ============================================================================
// Task 4: Summary Budgeting, --style-props, Issue Diversity, Warnings & Footer
// ============================================================================

test('Task 4: minimalSummary retains depth <= 1 selector DOM styles when first >= 5950 compaction tier fires', () => {
  const rootStyles = {
    display: 'grid',
    color: 'rgb(17, 24, 39)',
    fontSize: '20px',
  };
  const childStyles = {
    fontWeight: '700',
    lineHeight: '28px',
  };

  const fillerChildren = Array.from({ length: 18 }, (_, i) => ({
    tag: 'div',
    selector: `div.card-${i}`,
    rendered: true,
    ownText: `Card description ${i} `.repeat(4).trim(),
    rect: { viewport: { left: 0, top: i * 40, width: 320, height: 36 } },
  }));

  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: {
      requestedUrl: 'https://example.com/components',
      finalUrl: 'https://example.com/components',
      httpStatus: 200,
      title: 'Component Showcase',
    },
    environment: { viewport: { width: 1280, height: 800, dpr: 1, mobile: false } },
    dom: {
      selector: 'section.hero',
      selectorMatched: true,
      matchCount: 1,
      allMatches: false,
      stats: { elementNodes: 120 },
      tree: {
        tag: 'section',
        selector: 'section.hero',
        rendered: true,
        styles: rootStyles,
        children: [
          {
            tag: 'h1',
            selector: 'h1.hero-title',
            rendered: true,
            ownText: 'Hero Title',
            styles: childStyles,
            children: [
              {
                tag: 'span',
                selector: 'span.hero-badge',
                rendered: true,
                ownText: 'New',
                styles: { color: 'rgb(255, 0, 0)' },
              },
            ],
          },
          ...fillerChildren,
        ],
      },
    },
    issues: Array.from({ length: 8 }, (_, i) => ({
      code: `issue-code-${i}`,
      severity: 'warn',
      message: `Detailed diagnostic issue number ${i} affecting component layout and spacing across responsive breakpoints`,
    })),
    headings: {
      count: 25,
      items: Array.from({ length: 25 }, (_, i) => ({
        level: 2,
        text: `Section Heading Number ${i + 1} With Descriptive Subtitle Context`,
      })),
    },
    cssVars: {
      count: 20,
      vars: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`--design-token-color-${i}`, `hsl(${i * 15} 70% 50%)`]),
      ),
    },
    interactive: {
      items: Array.from({ length: 12 }, (_, i) => ({
        ref: `@e${i + 1}`,
        tag: 'button',
        role: 'button',
        name: `Interactive Control Button ${i + 1}`,
        rendered: true,
      })),
    },
  };

  const summary = minimalSummary(report);
  const serializedBytes = Buffer.byteLength(JSON.stringify(summary));

  assert.ok(serializedBytes < 6000, `Summary must stay under 6000 bytes, got ${serializedBytes}`);
  assert.equal(
    summary.issues.length,
    3,
    'First >= 5950 compaction tier should have fired and trimmed issues to 3',
  );
  assert.ok(summary.dom?.tree, 'Compacted selector DOM tree should remain present');
  assert.deepEqual(
    summary.dom.tree.styles,
    rootStyles,
    'Root selector DOM node (depth 0) must retain styles after tier-1 compaction',
  );
  assert.deepEqual(
    summary.dom.tree.children[0].styles,
    childStyles,
    'Direct child selector DOM node (depth 1) must retain styles after tier-1 compaction',
  );
  assert.equal(
    summary.dom.tree.children[0].children[0].styles,
    undefined,
    'Deeper selector DOM node (depth 2) should omit styles',
  );
});

test('Task 4: minimalSummary diversifies 8-item issues preview across distinct issue codes', () => {
  const issues = [
    ...Array.from({ length: 10 }, (_, i) => ({
      code: 'low-text-contrast',
      severity: 'warn',
      message: `Low contrast element #${i + 1}`,
    })),
    {
      code: 'image-missing-alt',
      severity: 'warn',
      message: 'Hero image missing alt attribute',
    },
    {
      code: 'small-touch-target',
      severity: 'info',
      message: 'Compact icon button smaller than 44x44px',
    },
  ];

  const summary = minimalSummary({
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    issues,
  });

  assert.equal(summary.issues.length, 8);
  const previewCodes = new Set(summary.issues.map((i) => i.code));
  assert.ok(previewCodes.has('low-text-contrast'), 'Preview must include low-text-contrast');
  assert.ok(previewCodes.has('image-missing-alt'), 'Preview must include image-missing-alt');
  assert.ok(previewCodes.has('small-touch-target'), 'Preview must include small-touch-target');
  assert.deepEqual(summary.layout.issueCounts, {
    'low-text-contrast': 10,
    'image-missing-alt': 1,
    'small-touch-target': 1,
  });
});

test('Task 4: minimalSummary preserves a ~200-char warning without mid-word truncation at 180 chars', () => {
  const exploreWarning =
    'Exploration (--explore) only clicks recognized disclosure toggles (aria-expanded, details/summary, tabs, accordions); arbitrary buttons and navigation links are intentionally skipped for safety.';
  assert.ok(
    exploreWarning.length > 180 && exploreWarning.length <= 220,
    `Test warning should be 181-220 chars, got ${exploreWarning.length}`,
  );

  const summary = minimalSummary({
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    warnings: [exploreWarning],
  });

  assert.equal(summary.warnings.length, 1);
  assert.equal(summary.warnings[0], exploreWarning);
});

test('Task 4: truncateOutput includes --no-max-output in the truncation footer', () => {
  const truncated = truncateOutput('x'.repeat(100), 25);
  assert.ok(truncated.startsWith('x'.repeat(25)));
  assert.ok(truncated.includes('[truncated: showing 25 of 100 chars.'));
  assert.ok(
    truncated.includes('--no-max-output'),
    `Truncation footer must mention --no-max-output, got: ${truncated}`,
  );
});

test('C7: massive cssVars (>25) does not starve interactive, headings, or 17-node selector DOM', () => {
  const dlChildren = Array.from({ length: 4 }, (_, i) => ({
    tag: 'div',
    selector: `div.row-${i}`,
    rendered: true,
    styles: { display: 'flex', padding: '12px', borderBottom: '1px solid #eee', gap: '8px' },
    children: [
      { tag: 'dt', selector: `dt.k-${i}`, ownText: `Term ${i}` },
      { tag: 'dd', selector: `dd.v-${i}`, ownText: `Value ${i}` },
    ],
  }));

  const report = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    dom: {
      selector: 'section.order-2 dl',
      selectorMatched: true,
      matchCount: 1,
      allMatches: false,
      stats: { elementNodes: 13 },
      tree: {
        tag: 'dl',
        selector: 'section.order-2 dl',
        rendered: true,
        styles: { display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '16px', margin: '0px' },
        children: dlChildren,
      },
    },
    cssVars: {
      count: 185,
      vars: Object.fromEntries(
        Array.from({ length: 185 }, (_, i) => [`--color-slate-${i}`, `oklch(0.${i % 9} 0.02 250)`]),
      ),
    },
    headings: {
      count: 6,
      items: Array.from({ length: 6 }, (_, i) => ({ level: 2, text: `Heading ${i + 1}` })),
    },
    interactive: {
      items: Array.from({ length: 6 }, (_, i) => ({
        ref: `@e${i + 1}`,
        tag: 'button',
        role: 'button',
        name: `Action ${i + 1}`,
        rendered: true,
      })),
    },
  };

  const summary = minimalSummary(report);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 6000);
  assert.equal(summary.headingsOutline, undefined, 'Must not emit 3rd headingsOutline duplicate');
  assert.deepEqual(summary.cssVars, { count: 185, vars: {}, truncated: true });
  assert.ok(summary.interactive.items.length > 0, 'interactive.items must not be emptied');
  assert.ok(summary.headings.items.length > 0, 'headings.items must not be emptied');
  assert.equal(summary.dom.tree.children.length, 4, 'All 4 dl rows must survive');
  assert.equal(summary.dom.tree.children[0].children[1].ownText, 'Value 0');
});

test('C7: --all-matches splits compactSelectorDom node budget across multiple roots', () => {
  const makeRoot = (idx) => ({
    tag: 'section',
    id: `root-${idx}`,
    children: Array.from({ length: 35 }, (_, c) => ({
      tag: 'a',
      ownText: `Link ${idx}-${c}`,
    })),
  });
  const summary = minimalSummary({
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    dom: {
      selector: 'section',
      selectorMatched: true,
      matchCount: 2,
      allMatches: true,
      stats: { elementNodes: 72 },
      tree: [makeRoot(1), makeRoot(2)],
    },
  });

  assert.equal(summary.dom.tree.length, 2, 'Both matching roots must be present');
  assert.ok(summary.dom.tree[0].children.length > 0, 'Root 1 must retain children');
  assert.ok(summary.dom.tree[1].children.length > 0, 'Root 2 must not be starved to 0 children');
});


test('F-R4: minimalSummary syncs summary.truncated.dom with actual DOM compaction across all tiers', () => {
  // 1. Over-budget summary (>= 5950) with tiny selector DOM fitting in (18, 4) -> must NOT set truncated.dom
  const noTruncReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    meta: { truncation: { dom: false } },
    dom: {
      selector: 'button#cta',
      selectorMatched: true,
      matchCount: 1,
      allMatches: false,
      stats: { elementNodes: 1 },
      truncated: false,
      tree: { tag: 'button', id: 'cta', ownText: 'Save' },
    },
    warnings: Array.from({ length: 12 }, (_, i) => `Operational warning ${i}: ${'w'.repeat(180)}`),
    issues: Array.from({ length: 10 }, (_, i) => ({
      code: `issue-${i}`,
      severity: 'warn',
      message: `Issue description ${i}: ${'x'.repeat(240)}`,
    })),
    interactive: {
      items: Array.from({ length: 15 }, (_, i) => ({
        ref: `@e${i + 1}`,
        tag: 'button',
        role: 'button',
        name: `Interactive control label ${i} ${'n'.repeat(40)}`,
        rendered: true,
      })),
    },
  };
  const noTruncSummary = minimalSummary(noTruncReport);
  assert.equal(noTruncSummary.dom.truncated, false);
  assert.notEqual(noTruncSummary.truncated?.dom, true);

  // 2. Under-budget summary (< 5950) where compactSelectorDom(30, 4) truncates -> must set truncated.dom = true
  const underBudgetTruncReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    dom: {
      selector: 'ul.list',
      selectorMatched: true,
      matchCount: 1,
      allMatches: false,
      stats: { elementNodes: 40 },
      truncated: false,
      tree: {
        tag: 'ul',
        children: Array.from({ length: 35 }, (_, i) => ({ tag: 'li', ownText: `Item ${i}` })),
      },
    },
  };
  const underBudgetSummary = minimalSummary(underBudgetTruncReport);
  assert.equal(underBudgetSummary.dom.truncated, true);
  assert.equal(underBudgetSummary.truncated?.dom, true);

  // 3. Over-budget where (18, 4) does not truncate (14 nodes), then (10, 3) truncates -> must set truncated.dom = true
  const laterTierReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    target: { requestedUrl: 'https://example.com', finalUrl: 'https://example.com', httpStatus: 200 },
    dom: {
      selector: 'div.panel',
      selectorMatched: true,
      matchCount: 1,
      allMatches: false,
      stats: { elementNodes: 14 },
      truncated: false,
      tree: {
        tag: 'div',
        children: Array.from({ length: 13 }, (_, i) => ({
          tag: 'div',
          id: `row-identifier-with-long-suffix-${i}-${'id'.repeat(30)}`,
          selector: `div.panel-row-selector-${i}.${'cls-'.repeat(40)}item`,
          ownText: `Row ${i} ${'a'.repeat(110)}`,
        })),
      },
    },
    issues: Array.from({ length: 8 }, (_, i) => ({
      code: `c-${i}`,
      severity: 'warn',
      message: `M ${i} ${'z'.repeat(180)}`,
    })),
    interactive: {
      items: Array.from({ length: 20 }, (_, i) => ({
        ref: `@e${i + 1}`,
        tag: 'a',
        role: 'link',
        name: `Navigation item ${i} ${'k'.repeat(40)}`,
        href: `https://example.com/item/${i}/${'p'.repeat(50)}`,
        rendered: true,
      })),
    },
    headings: {
      count: 15,
      items: Array.from({ length: 15 }, (_, i) => ({ level: 2, text: `Heading ${i} ${'h'.repeat(100)}` })),
    },
    warnings: Array.from({ length: 10 }, (_, i) => `Warning ${i} ${'w'.repeat(200)}`),
  };
  const laterTierSummary = minimalSummary(laterTierReport);
  assert.equal(laterTierSummary.dom.truncated, true);
  assert.equal(laterTierSummary.truncated?.dom, true);

  // 4. Unmatched selector with tree: null under >= 5950 must NOT be marked truncated
  const unmatchedReport = {
    ...noTruncReport,
    dom: {
      selector: '#does-not-exist',
      selectorMatched: false,
      matchCount: 0,
      allMatches: false,
      stats: { elementNodes: 5 },
      truncated: false,
      tree: null,
    },
  };
  const unmatchedSummary = minimalSummary(unmatchedReport);
  assert.equal(unmatchedSummary.dom.tree, null);
  assert.equal(unmatchedSummary.dom.truncated, false);
  assert.notEqual(unmatchedSummary.truncated?.dom, true);
});
