import test from 'node:test';
import assert from 'node:assert/strict';
import { inPageInteractionProbe, interactionSafety } from '../../dist/agentsEye.mjs';

function createMockElement(tag, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    children,
    childNodes: children,
    childElementCount: children.length,
    isConnected: true,
    style: {},
    get attributes() {
      return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value }));
    },
    closest: () => null,
    getAttribute: (k) => attrMap.get(k) ?? null,
    hasAttribute: (k) => attrMap.has(k),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    removeAttribute: (k) => attrMap.delete(k),
    getClientRects: () => [{ x: 0, y: 0, width: 100, height: 40 }],
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
    }),
    getRootNode: () => el.ownerDocument || null,
  };
  for (const child of children) {
    child.parentElement = el;
  }
  return el;
}

test('inPageInteractionProbe snapshot: prioritizes interactive controls & dialogs over metadata and fills to 500', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  try {
    const headChildren = [];
    for (let i = 0; i < 30; i++) {
      headChildren.push(createMockElement('meta', { name: `meta-${i}`, content: 'test' }));
      headChildren.push(createMockElement('script', { src: `script-${i}.js` }));
    }
    const head = createMockElement('head', {}, headChildren);

    const bodyChildren = [];
    // 600 generic divs
    for (let i = 0; i < 600; i++) {
      bodyChildren.push(createMockElement('div', { id: `div-${i}` }));
    }

    // High priority elements placed at the very end of body (indexes 600+)
    const dialogEl = createMockElement('dialog', { id: 'modal-dialog' });
    const modalDiv = createMockElement('div', { role: 'dialog', id: 'role-dialog' });
    const actionBtn = createMockElement('button', { id: 'confirm-btn', 'aria-label': 'Confirm Action' });
    const textInput = createMockElement('input', { type: 'text', id: 'name-input' });
    const stickyHeader = createMockElement('header', { id: 'sticky-bar' });
    stickyHeader.style.position = 'sticky';

    bodyChildren.push(dialogEl, modalDiv, actionBtn, textInput, stickyHeader);

    const body = createMockElement('body', {}, bodyChildren);
    const html = createMockElement('html', {}, [head, body]);

    const allElements = [html, head, ...headChildren, body, ...bodyChildren];
    const mockDoc = {
      nodeType: 9,
      documentElement: html,
      body,
      querySelectorAll: (sel) => (sel === '*' ? allElements : []),
      location: { href: 'http://localhost/test', origin: 'http://localhost', pathname: '/test' },
    };

    const mockWin = {
      innerWidth: 1024,
      innerHeight: 768,
      location: mockDoc.location,
      document: mockDoc,
      getComputedStyle: (el) => ({
        display: el.tagName === 'META' || el.tagName === 'SCRIPT' ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
        position: el.style?.position || 'static',
      }),
    };

    globalThis.document = mockDoc;
    globalThis.window = mockWin;
    globalThis.location = mockDoc.location;
    globalThis.performance = { timeOrigin: 100 };
    globalThis.innerWidth = 1024;
    globalThis.innerHeight = 768;
    globalThis.getComputedStyle = mockWin.getComputedStyle;

    const res = inPageInteractionProbe({ op: 'snapshot' }, interactionSafety);

    assert.equal(res.nodes.length, 500, 'Snapshot must be capped at 500 nodes');
    assert.equal(res.truncated, true, 'Snapshot must report truncated: true');

    // Verify metadata tags are excluded
    const tags = res.nodes.map((n) => n.tag.toUpperCase());
    assert.ok(!tags.includes('META'), 'META must be excluded');
    assert.ok(!tags.includes('SCRIPT'), 'SCRIPT must be excluded');
    assert.ok(!tags.includes('HEAD'), 'HEAD must be excluded');

    // Verify prioritized controls at the bottom of the DOM are retained
    const ids = res.nodes.map((n) => n.id);
    const dialogNode = res.nodes.find((n) => n.tag.toUpperCase() === 'DIALOG');
    assert.ok(dialogNode, 'dialog must be present in snapshot despite being at bottom of DOM');

    const buttonNode = res.nodes.find((n) => n.tag.toUpperCase() === 'BUTTON');
    assert.ok(buttonNode, 'button must be present in snapshot');

    const roleDialogNode = res.nodes.find((n) => n.role === 'dialog');
    assert.ok(roleDialogNode, 'role="dialog" must be present in snapshot');

    const inputNode = res.nodes.find((n) => n.tag.toUpperCase() === 'INPUT');
    assert.ok(inputNode, 'input must be present in snapshot');

    const stickyNode = res.nodes.find((n) => n.position === 'sticky');
    assert.ok(stickyNode, 'sticky container must be present in snapshot');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});
