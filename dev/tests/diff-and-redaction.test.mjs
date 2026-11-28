import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diffReports,
  redactReport,
  redactString,
  redactUrl,
  SCHEMA_VERSION,
  computeUnifiedTextDiff,
  diffInteractiveSnapshots,
} from '../../dist/agentsEye.mjs';

test('diffReports: identical reports produce zero new issues and zero new errors', () => {
  const baseReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'run-1' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    layout: { horizontalOverflow: false },
    issues: [{ code: 'contrast-low', message: 'Low contrast on button' }],
    errors: {
      uncaught: [{ message: 'TypeError: undefined is not a function' }],
      logErrors: [],
    },
    dom: { tree: { tag: 'html', children: [{ tag: 'body' }] } },
    network: { failures: [] },
  };

  const diff = diffReports(baseReport, baseReport);
  assert.equal(diff.summary.newErrors, 0);
  assert.equal(diff.summary.newIssues, 0);
  assert.equal(diff.summary.added, 0);
  assert.equal(diff.summary.removed, 0);
});

test('diffReports: detects newly introduced errors and issues', () => {
  const before = {
    ok: true,
    run: { id: 'run-before' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: { tree: { tag: 'html' } },
  };

  const after = {
    ok: true,
    run: { id: 'run-after' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [{ code: 'horizontal-document-overflow', message: 'Width exceeds viewport' }],
    errors: {
      uncaught: [{ message: 'Uncaught Error: Crash after edit' }],
      logErrors: [],
    },
    dom: { tree: { tag: 'html' } },
  };

  const diff = diffReports(before, after);
  assert.equal(diff.summary.newErrors, 1);
  assert.equal(diff.summary.newIssues, 1);
});

test('redactString: masks sensitive bearer tokens and secrets', () => {
  const input = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSecret';
  const redacted = redactString(input, 'sensitive');
  assert.doesNotMatch(redacted, /doNotLeakThisSecret/);
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(redacted.includes('[REDACTED:JWT]'));

  const apiKeyInput = 'Using API Key: sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456';
  const redactedKey = redactString(apiKeyInput, 'sensitive');
  assert.doesNotMatch(redactedKey, /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redactedKey.includes('[REDACTED:KEY]'));

  const modernAiKeys = 'OpenAI: sk-proj-abc1234567890def_gh-ijk and Anthropic: sk-ant-api03-1234567890abcdef_gh';
  const redactedModern = redactString(modernAiKeys, 'sensitive');
  assert.doesNotMatch(redactedModern, /sk-proj-/);
  assert.doesNotMatch(redactedModern, /sk-ant-api03-/);
  assert.equal(redactedModern, 'OpenAI: [REDACTED:KEY] and Anthropic: [REDACTED:KEY]');

  const jsonInput = '{"auth_token": "supersecret123", "password": "mySecretPassword", "unrelated": "safeValue"}';
  const redactedJson = redactString(jsonInput, 'sensitive');
  assert.doesNotMatch(redactedJson, /supersecret123/);
  assert.doesNotMatch(redactedJson, /mySecretPassword/);
  assert.ok(redactedJson.includes('"auth_token": "[REDACTED]"'));
  assert.ok(redactedJson.includes('"password": "[REDACTED]"'));
  assert.ok(redactedJson.includes('safeValue'));
});

test('redactString: masks emails in redact all mode', () => {
  const input = 'Contact user at secret.admin@example.corp for access';
  const sensitiveMode = redactString(input, 'sensitive');
  assert.ok(sensitiveMode.includes('secret.admin@example.corp'), 'sensitive mode preserves email');

  const allMode = redactString(input, 'all');
  assert.doesNotMatch(allMode, /secret\.admin@example\.corp/);
  assert.ok(allMode.includes('[REDACTED:EMAIL]'));
});

test('redactUrl: masks query credentials in URLs', () => {
  const urlWithKey = 'https://api.internal/endpoint?api_key=myPrivateApiKey&filter=active';
  const redactedUrl = redactUrl(urlWithKey, 'sensitive');
  assert.doesNotMatch(redactedUrl, /myPrivateApiKey/);
  assert.ok(redactedUrl.includes('api_key=[REDACTED]'));
  assert.ok(redactedUrl.includes('filter=active'));
});

test('redactUrl: masks basic auth credentials when mode !== "none"', () => {
  const urlWithCreds = 'https://admin:supersecret123@api.example.com/v1/resource';
  const redactedSensitive = redactUrl(urlWithCreds, 'sensitive');
  assert.doesNotMatch(redactedSensitive, /supersecret123/);
  assert.doesNotMatch(redactedSensitive, /admin:supersecret123/);
  assert.ok(!redactedSensitive.includes('supersecret123'));

  const redactedAll = redactUrl(urlWithCreds, 'all');
  assert.doesNotMatch(redactedAll, /supersecret123/);
});

test('redactUrl: redacts hash fragments starting with "#token=", "#code=", or containing [?&]', () => {
  const urlWithDirectHash = 'https://app.example.com/callback#access_token=sensitive_jwt_token&token_type=bearer';
  const redactedDirect = redactUrl(urlWithDirectHash, 'sensitive');
  assert.doesNotMatch(redactedDirect, /sensitive_jwt_token/);
  assert.ok(redactedDirect.includes('#[REDACTED]'));

  const urlWithCodeHash = 'https://example.com/cb#code=oauth_secret_123';
  const redactedCode = redactUrl(urlWithCodeHash, 'sensitive');
  assert.doesNotMatch(redactedCode, /oauth_secret_123/);
  assert.ok(redactedCode.includes('#[REDACTED]'));

  const urlWithRouteHash = 'https://app.example.com/#/dashboard?token=secretKey123';
  const redactedRoute = redactUrl(urlWithRouteHash, 'sensitive');
  assert.doesNotMatch(redactedRoute, /secretKey123/);
  assert.ok(redactedRoute.includes('#[REDACTED]'));
});

test('redactUrl: preserves raw URLs when mode === "none"', () => {
  const rawUrl = 'https://admin:supersecret@example.com/api?api_key=myKey123#access_token=secretToken';
  const result = redactUrl(rawUrl, 'none');
  assert.equal(result, rawUrl, 'mode="none" must return unmodified raw URL string');
});

test('computeUnifiedTextDiff: identical inputs return empty diff and changed=false', () => {
  const text = 'line 1\nline 2\nline 3';
  const result = computeUnifiedTextDiff(text, text);
  assert.equal(result.changed, false);
  assert.equal(result.diff, '');
  assert.equal(result.additions, 0);
  assert.equal(result.removals, 0);
  assert.equal(result.unchanged, 3);
});

test('computeUnifiedTextDiff: detects line additions and removals', () => {
  const before = 'line 1\nline 2';
  const after = 'line 1\nline 3';
  const result = computeUnifiedTextDiff(before, after);
  assert.equal(result.changed, true);
  assert.ok(result.diff.includes('- line 2'));
  assert.ok(result.diff.includes('+ line 3'));
  assert.equal(result.additions, 1);
  assert.equal(result.removals, 1);
});

test('diffInteractiveSnapshots: identical snapshots return kind unchanged and changed=false', () => {
  const items = [
    { ref: '@e1', role: 'button', name: 'Submit' },
    { ref: '@e2', role: 'link', name: 'Home' },
  ];
  const treeText = '@e1 [button] "Submit"\n@e2 [link] "Home"\n';
  const delta = diffInteractiveSnapshots(items, items, treeText, treeText);

  assert.equal(delta.kind, 'unchanged');
  assert.equal(delta.changed, false);
  assert.equal(delta.additions, 0);
  assert.equal(delta.removals, 0);
});

test('diffInteractiveSnapshots: detects additions, removals, and replacements', () => {
  const beforeItems = [
    { ref: '@e1', role: 'button', name: 'Submit', disabled: false },
    { ref: '@e2', role: 'link', name: 'Help' },
  ];
  const afterItems = [
    { ref: '@e1', role: 'button', name: 'Submit', disabled: true },
    { ref: '@e3', role: 'textbox', name: 'Search', tag: 'input' },
  ];
  const beforeTree = '@e1 [button] "Submit"\n@e2 [link] "Help"';
  const afterTree = '@e1 [button] "Submit" [disabled]\n@e3 [textbox] "Search"';

  const delta = diffInteractiveSnapshots(beforeItems, afterItems, beforeTree, afterTree);

  assert.equal(delta.kind, 'delta');
  assert.equal(delta.changed, true);
  assert.ok(delta.changes);
  assert.ok(delta.changes.some((c) => c.op === 'remove' && c.ref === '@e2'));
  assert.ok(delta.changes.some((c) => c.op === 'add' && c.ref === '@e3'));
  assert.ok(delta.changes.some((c) => c.op === 'replace' && c.ref === '@e1'));
  assert.equal(delta.replacements, 1);
  assert.equal(delta.additions, 1);
  assert.equal(delta.removals, 1);
  // unchanged should be 0 because after has 2 items: 1 addition (@e3) + 1 replacement (@e1)
  assert.equal(delta.unchanged, 0);
});

test('computeUnifiedTextDiff: detects duplicate line additions and line reordering', () => {
  const beforeDup = 'btn\nbtn';
  const afterDup = 'btn\nbtn\nbtn';
  const resDup = computeUnifiedTextDiff(beforeDup, afterDup);
  assert.equal(resDup.changed, true);
  assert.equal(resDup.additions, 1);
  assert.equal(resDup.removals, 0);

  const beforeSwap = 'line A\nline B';
  const afterSwap = 'line B\nline A';
  const resSwap = computeUnifiedTextDiff(beforeSwap, afterSwap);
  assert.equal(resSwap.changed, true);
  assert.ok(resSwap.additions > 0 || resSwap.removals > 0);
});

test('diffInteractiveSnapshots: stable composite key avoids false replacements on ref shift', () => {
  const beforeItems = [
    { ref: '@e1', tag: 'button', role: 'button', name: 'Submit', cssPath: '#btn-submit' },
    { ref: '@e2', tag: 'a', role: 'link', name: 'Help', cssPath: '#link-help' },
  ];
  // A new element is prepended at the top, shifting Submit to @e2 and Help to @e3
  const afterItems = [
    { ref: '@e1', tag: 'button', role: 'button', name: 'Banner Promo', cssPath: '#promo-banner' },
    { ref: '@e2', tag: 'button', role: 'button', name: 'Submit', cssPath: '#btn-submit' },
    { ref: '@e3', tag: 'a', role: 'link', name: 'Help', cssPath: '#link-help' },
  ];

  const delta = diffInteractiveSnapshots(beforeItems, afterItems, '', '');
  assert.equal(delta.additions, 1);
  assert.equal(delta.removals, 0);
  assert.equal(delta.replacements, 0);
  assert.equal(delta.unchanged, 2);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].op, 'add');
  assert.equal(delta.changes[0].ref, '@e1');
  assert.equal(delta.changes[0].name, 'Banner Promo');
});

test('redactReport: redacts secrets and credentials in string arrays', () => {
  const report = {
    ok: true,
    headingsOutline: [
      'H1: Public Title',
      'H2: Secret sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456',
    ],
    warnings: [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSecret',
    ],
    notes: [
      'Safe note',
      'Card: 4111 1111 1111 1111',
    ],
  };

  const redacted = redactReport(report, 'sensitive');
  assert.equal(redacted.ok, true);
  assert.equal(redacted.headingsOutline[0], 'H1: Public Title');
  assert.doesNotMatch(redacted.headingsOutline[1], /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redacted.headingsOutline[1].includes('[REDACTED:KEY]'));

  assert.doesNotMatch(redacted.warnings[0], /doNotLeakThisSecret/);
  assert.ok(redacted.warnings[0].includes('[REDACTED:JWT]'));

  assert.equal(redacted.notes[0], 'Safe note');
  assert.doesNotMatch(redacted.notes[1], /4111 1111 1111 1111/);
  assert.ok(redacted.notes[1].includes('[REDACTED:CARD]'));
});

test('redactReport: redacts secrets formatted inside interactiveTreeText', () => {
  const report = {
    interactiveTreeText: '1. Button "Enter token sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456" [ref=@e1]\n2. Link "Safe link"',
  };

  const redacted = redactReport(report, 'sensitive');
  assert.doesNotMatch(redacted.interactiveTreeText, /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redacted.interactiveTreeText.includes('[REDACTED:KEY]'));
  assert.ok(redacted.interactiveTreeText.includes('Link "Safe link"'));
});

test('diffInteractiveSnapshots: records replace when expanded, selected, or checked changes without additions or removals', () => {
  const cases = [
    {
      label: 'expanded',
      before: [{ ref: '@e1', tag: 'button', role: 'button', name: 'Menu', cssPath: '#menu-btn', expanded: false }],
      after: [{ ref: '@e1', tag: 'button', role: 'button', name: 'Menu', cssPath: '#menu-btn', expanded: true }],
    },
    {
      label: 'selected',
      before: [{ ref: '@e1', tag: 'button', role: 'tab', name: 'Details', cssPath: '#tab-details', selected: false }],
      after: [{ ref: '@e1', tag: 'button', role: 'tab', name: 'Details', cssPath: '#tab-details', selected: true }],
    },
    {
      label: 'checked',
      before: [{ ref: '@e1', tag: 'input', role: 'checkbox', name: 'Agree', cssPath: '#cb-agree', checked: false }],
      after: [{ ref: '@e1', tag: 'input', role: 'checkbox', name: 'Agree', cssPath: '#cb-agree', checked: 'mixed' }],
    },
  ];

  for (const { label, before, after } of cases) {
    const delta = diffInteractiveSnapshots(before, after, '', '');
    assert.equal(delta.kind, 'delta', `Expected delta when ${label} changes`);
    assert.equal(delta.changed, true, `Expected changed=true when ${label} changes`);
    assert.equal(delta.additions, 0, `Expected 0 additions when ${label} changes`);
    assert.equal(delta.removals, 0, `Expected 0 removals when ${label} changes`);
    assert.equal(delta.replacements, 1, `Expected 1 replacement when ${label} changes`);
    assert.equal(delta.unchanged, 0, `Expected 0 unchanged when ${label} changes`);
    assert.equal(delta.changes.length, 1);
    assert.equal(delta.changes[0].op, 'replace', `Expected op="replace" when ${label} changes`);
    assert.equal(delta.changes[0].ref, '@e1');
  }
});

test('redactReport: sanitizes secrets inside storage.localStorage.error and storage.sessionStorage.error', () => {
  const report = {
    ok: true,
    storage: {
      localStorage: {
        available: false,
        error: 'SecurityError: Failed with Bearer secret-token-1234567890',
      },
      sessionStorage: {
        available: false,
        error: 'Blocked key sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456',
      },
    },
  };

  const redacted = redactReport(report, 'sensitive');
  assert.equal(redacted.storage.localStorage.available, false);
  assert.doesNotMatch(redacted.storage.localStorage.error, /secret-token-1234567890/);
  assert.ok(redacted.storage.localStorage.error.includes('Bearer [REDACTED]'));

  assert.equal(redacted.storage.sessionStorage.available, false);
  assert.doesNotMatch(redacted.storage.sessionStorage.error, /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redacted.storage.sessionStorage.error.includes('[REDACTED:KEY]'));
});

test('redactString: redacts Persian and Arabic-Indic Luhn-valid cards while leaving non-Luhn or alphanumeric IDs untouched', () => {
  const persianCard = 'کارت: ۴۱۱۱ ۱۱۱۱ ۱۱۱۱ ۱۱۱۱';
  const arabicCard = 'بطاقة: ٤١١١-١١١١-١١١١-١١١١';
  const nonLuhn = 'شماره پیگیری: ۴۱۱۱ ۱۱۱۱ ۱۱۱۱ ۱۱۱۲';
  const attachedAlnum = 'order4111111111111111';

  assert.equal(redactString(persianCard, 'sensitive'), 'کارت: [REDACTED:CARD]');
  assert.equal(redactString(arabicCard, 'sensitive'), 'بطاقة: [REDACTED:CARD]');
  assert.equal(redactString(nonLuhn, 'sensitive'), nonLuhn);
  assert.equal(redactString(attachedAlnum, 'sensitive'), attachedAlnum);
});

test('redactReport: applies redactUrl to action property and attributes.action while preserving non-URL action labels', () => {
  const report = {
    forms: [
      {
        action: 'https://admin:secretpass@example.com/submit?token=abc123&next=/home#access_token=xyz',
        attributes: {
          action: 'https://user:pw@example.com/login?api_key=k999&tab=info#code=c123',
        },
      },
    ],
    interactions: {
      actions: [{ action: 'click', target: '#btn' }],
    },
  };

  const redacted = redactReport(report, 'sensitive');
  assert.doesNotMatch(redacted.forms[0].action, /admin|secretpass|abc123|xyz/);
  assert.ok(redacted.forms[0].action.includes('token=[REDACTED]'));
  assert.ok(redacted.forms[0].action.endsWith('#[REDACTED]'));

  assert.doesNotMatch(redacted.forms[0].attributes.action, /user|pw|k999|c123/);
  assert.ok(redacted.forms[0].attributes.action.includes('api_key=[REDACTED]'));
  assert.ok(redacted.forms[0].attributes.action.endsWith('#[REDACTED]'));

  assert.equal(redacted.interactions.actions[0].action, 'click');
});
