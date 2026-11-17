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

test('diffReports: traverses fragment wrappers from --visible-only instead of dropping visible descendants', () => {
  const rect1 = { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
  const rect2 = { left: 10, top: 60, right: 110, bottom: 90, width: 100, height: 30 };

  const before = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'frag-before' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            type: 'fragment',
            children: [
              {
                tag: 'button',
                id: 'visible-kept',
                selector: 'button#visible-kept',
                rect: { viewport: rect1 },
                styles: { color: 'rgb(0, 0, 0)' },
              },
              {
                tag: 'span',
                id: 'visible-removed',
                selector: 'span#visible-removed',
                rect: { viewport: rect1 },
                styles: { color: 'rgb(0, 0, 0)' },
              },
            ],
          },
        ],
      },
    },
  };

  const after = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'frag-after' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            type: 'fragment',
            children: [
              {
                tag: 'button',
                id: 'visible-kept',
                selector: 'button#visible-kept',
                rect: { viewport: rect2 },
                styles: { color: 'rgb(255, 0, 0)' },
              },
              {
                tag: 'a',
                id: 'visible-added',
                selector: 'a#visible-added',
                rect: { viewport: rect1 },
                styles: { color: 'rgb(0, 0, 255)' },
              },
            ],
          },
        ],
      },
    },
  };

  const diff = diffReports(before, after);
  assert.equal(diff.summary.added, 1, 'Expected added visible descendant inside fragment');
  assert.equal(diff.summary.removed, 1, 'Expected removed visible descendant inside fragment');
  assert.equal(diff.summary.layoutChanged, 1, 'Expected layout change inside fragment');
  assert.equal(diff.summary.styleChanged, 1, 'Expected style change inside fragment');
});

test('diffReports: scopes #id keys per shadow root and iframe without breaking same-root ID moves', () => {
  const rectA = { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
  const rectB = { left: 200, top: 10, right: 300, bottom: 40, width: 100, height: 30 };

  // 1. Distinct shadow roots containing identical #action IDs must not collide
  const shadowBefore = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'shadow-before' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            tag: 'div',
            id: 'host-a',
            shadowRoot: {
              mode: 'open',
              children: [
                {
                  tag: 'button',
                  id: 'action',
                  selector: 'button#action',
                  rect: { viewport: rectA },
                  styles: { color: 'rgb(0, 0, 0)' },
                },
              ],
            },
          },
          {
            tag: 'div',
            id: 'host-b',
            shadowRoot: {
              mode: 'open',
              children: [
                {
                  tag: 'button',
                  id: 'action',
                  selector: 'button#action',
                  rect: { viewport: rectB },
                  styles: { color: 'rgb(0, 0, 255)' },
                },
              ],
            },
          },
        ],
      },
    },
  };

  const shadowAfter = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'shadow-after' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            tag: 'div',
            id: 'host-a',
            shadowRoot: {
              mode: 'open',
              children: [
                {
                  tag: 'button',
                  id: 'action',
                  selector: 'button#action',
                  rect: { viewport: rectA },
                  styles: { color: 'rgb(255, 0, 0)' },
                },
              ],
            },
          },
          {
            tag: 'div',
            id: 'host-b',
            shadowRoot: { mode: 'open', children: [] },
          },
        ],
      },
    },
  };

  const shadowDiff = diffReports(shadowBefore, shadowAfter);
  assert.equal(shadowDiff.summary.added, 0);
  assert.equal(shadowDiff.summary.removed, 1, 'Removing #action from #host-b shadow root must be detected');
  assert.equal(shadowDiff.summary.styleChanged, 1, 'Style change on #host-a #action must not be masked by #host-b');

  // 2. Distinct iframes containing identical #banner IDs must not collide
  const frameBefore = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'frame-before' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            tag: 'iframe',
            id: 'frame-a',
            frameContent: {
              tag: 'html',
              children: [
                {
                  tag: 'div',
                  id: 'banner',
                  selector: 'div#banner',
                  rect: { viewport: rectA },
                  styles: { display: 'block' },
                },
              ],
            },
          },
          {
            tag: 'iframe',
            id: 'frame-b',
            frameContent: {
              tag: 'html',
              children: [
                {
                  tag: 'div',
                  id: 'banner',
                  selector: 'div#banner',
                  rect: { viewport: rectB },
                  styles: { display: 'block' },
                },
              ],
            },
          },
        ],
      },
    },
  };

  const frameAfter = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'frame-after' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            tag: 'iframe',
            id: 'frame-a',
            frameContent: {
              tag: 'html',
              children: [
                {
                  tag: 'div',
                  id: 'banner',
                  selector: 'div#banner',
                  rect: { viewport: rectA },
                  styles: { display: 'none' },
                },
              ],
            },
          },
          {
            tag: 'iframe',
            id: 'frame-b',
            frameContent: { tag: 'html', children: [] },
          },
        ],
      },
    },
  };

  const frameDiff = diffReports(frameBefore, frameAfter);
  assert.equal(frameDiff.summary.added, 0);
  assert.equal(frameDiff.summary.removed, 1, 'Removing #banner from #frame-b must be detected');
  assert.equal(frameDiff.summary.styleChanged, 1, 'Style change on #frame-a #banner must not be masked by #frame-b');

  // 3. Moving an element within the same root still matches by ID
  const moveBefore = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'move-before' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          {
            tag: 'section',
            id: 'left',
            children: [
              {
                tag: 'div',
                id: 'card',
                selector: 'div#card',
                rect: { viewport: rectA },
                styles: { color: 'rgb(0, 0, 0)' },
              },
            ],
          },
          { tag: 'section', id: 'right', children: [] },
        ],
      },
    },
  };

  const moveAfter = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    run: { id: 'move-after' },
    issues: [],
    errors: { uncaught: [], logErrors: [] },
    dom: {
      tree: {
        tag: 'body',
        children: [
          { tag: 'section', id: 'left', children: [] },
          {
            tag: 'section',
            id: 'right',
            children: [
              {
                tag: 'div',
                id: 'card',
                selector: 'div#card',
                rect: { viewport: rectB },
                styles: { color: 'rgb(0, 0, 0)' },
              },
            ],
          },
        ],
      },
    },
  };

  const moveDiff = diffReports(moveBefore, moveAfter);
  assert.equal(moveDiff.summary.added, 0, 'Moving #card within same root must not appear as added');
  assert.equal(moveDiff.summary.removed, 0, 'Moving #card within same root must not appear as removed');
  assert.equal(moveDiff.summary.layoutChanged, 1, 'Moving #card within same root should report layout change');
});
