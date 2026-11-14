import test from 'node:test';
import assert from 'node:assert/strict';
import { diffReports, SCHEMA_VERSION } from '../../dist/agentsEye.mjs';

test('diffReports: semantic keying prevents false-positive diffs on sibling insertion', () => {
  const rectA = { left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 };
  const rectB = { left: 100, top: 10, right: 220, bottom: 40, width: 120, height: 30 };
  const rectC = { left: 230, top: 10, right: 280, bottom: 40, width: 50, height: 30 };

  const childA = {
    tag: 'button',
    testId: 'submit-action',
    selector: 'button[data-testid="submit-action"]',
    rect: { viewport: rectA },
    styles: { color: 'blue' },
  };

  const childB = {
    tag: 'input',
    attributes: { name: 'email-address' },
    selector: 'input[name="email-address"]',
    rect: { viewport: rectB },
    styles: { color: 'black' },
  };

  const childC = {
    tag: 'a',
    id: 'terms-link',
    selector: '#terms-link',
    rect: { viewport: rectC },
    styles: { color: 'purple' },
  };

  const beforeReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'run-before' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'div',
        id: 'main-container',
        children: [childA, childB, childC],
      },
    },
  };

  // Newly inserted button at index 0 before childA
  const newInsertedChild = {
    tag: 'button',
    testId: 'banner-close',
    selector: 'button[data-testid="banner-close"]',
    rect: { viewport: { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 } },
    styles: { color: 'gray' },
  };

  const afterReport = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'run-after' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'div',
        id: 'main-container',
        // New sibling inserted at the beginning
        children: [newInsertedChild, childA, childB, childC],
      },
    },
  };

  const diff = diffReports(beforeReport, afterReport);

  // Exactly 1 added element (the new button)
  assert.equal(diff.summary.added, 1, 'Only the new sibling should be marked added');
  assert.equal(diff.summary.removed, 0, 'No existing siblings should be marked removed');
  assert.equal(
    diff.summary.layoutChanged,
    0,
    'Existing siblings with testId, name, or id must not suffer false-positive layout changes',
  );
  assert.equal(diff.summary.styleChanged, 0, 'No false-positive style changes');
});

test('diffReports: role and accessibleName semantic keying is stable against sibling insertion', () => {
  const rectTab1 = { left: 10, top: 0, right: 60, bottom: 30, width: 50, height: 30 };
  const rectTab2 = { left: 70, top: 0, right: 120, bottom: 30, width: 50, height: 30 };

  const tab1 = {
    tag: 'div',
    role: 'tab',
    accessibleName: 'Overview',
    selector: 'div[role="tab"]:nth-of-type(1)',
    rect: { viewport: rectTab1 },
    styles: { display: 'block' },
  };

  const tab2 = {
    tag: 'div',
    role: 'tab',
    accessibleName: 'Settings',
    selector: 'div[role="tab"]:nth-of-type(2)',
    rect: { viewport: rectTab2 },
    styles: { display: 'block' },
  };

  const before = {
    ok: true,
    run: { id: 'r1' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'div',
        id: 'tabs-bar',
        children: [tab1, tab2],
      },
    },
  };

  const newTab = {
    tag: 'div',
    role: 'tab',
    accessibleName: 'Welcome',
    selector: 'div[role="tab"]:nth-of-type(1)',
    rect: { viewport: { left: 0, top: 0, right: 10, bottom: 30, width: 10, height: 30 } },
    styles: { display: 'block' },
  };

  const after = {
    ok: true,
    run: { id: 'r2' },
    target: { requestedUrl: 'http://test.local', finalUrl: 'http://test.local' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'div',
        id: 'tabs-bar',
        children: [newTab, tab1, tab2],
      },
    },
  };

  const diff = diffReports(before, after);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 0);
  assert.equal(diff.summary.layoutChanged, 0);
});
