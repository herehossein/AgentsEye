import test from 'node:test';
import assert from 'node:assert/strict';
import { inPageProbe, makeProbeConfig } from '../../dist/agentsEye.mjs';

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
    matches: (s) => {
      if (s.includes('button') && tag.toLowerCase() === 'button') return true;
      if (s.includes('a[href]') && tag.toLowerCase() === 'a' && attrMap.has('href')) return true;
      if (s.includes('summary') && tag.toLowerCase() === 'summary') return true;
      if (s.includes('[role="tab"]') && attrMap.get('role') === 'tab') return true;
      if (s === 'img' && tag.toLowerCase() === 'img') return true;
      return false;
    },
    contains(candidate) {
      if (candidate === this) return true;
      return children.some((child) => (child.contains ? child.contains(candidate) : child === candidate));
    },
    getClientRects: () => [{ x: 0, y: 0, width: 100, height: 40 }],
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 40, top: 0, bottom: 40, left: 0, right: 100 }),
    getRootNode: () => el.ownerDocument || null,
  };
  for (const child of children) {
    child.parentElement = el;
  }
  return el;
}

test('inPageProbe: respects maxInteractive cap and marks truncated while setting refs on all matched elements', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRefs = globalThis.__agentsEyeRefsV1;

  try {
    const buttons = [];
    for (let i = 0; i < 10; i++) {
      buttons.push(createMockElement('button', { id: `btn-${i}`, 'aria-label': `Action ${i}` }));
    }

    const body = createMockElement('body', {}, buttons);
    const html = createMockElement('html', {}, [body]);

    const allElements = [html, body, ...buttons];
    const mockDoc = {
      nodeType: 9,
      documentElement: html,
      body,
      querySelectorAll: (sel) => (sel === '*' ? allElements : []),
      querySelector: () => null,
      location: { href: 'http://localhost/test' },
      readyState: 'complete',
      contentType: 'text/html',
      characterSet: 'UTF-8',
      compatMode: 'CSS1Compat',
    };

    const mockWin = {
      location: mockDoc.location,
      innerWidth: 1024,
      innerHeight: 768,
      scrollX: 0,
      scrollY: 0,
      getComputedStyle: () => ({
        getPropertyValue: (p) => (p === 'visibility' ? 'visible' : p === 'display' ? 'block' : ''),
        visibility: 'visible',
        display: 'block',
        opacity: '1',
        cursor: 'default',
        position: 'static',
      }),
    };

    globalThis.document = mockDoc;
    globalThis.window = mockWin;

    const config = makeProbeConfig({ maxInteractive: 4 });
    const report = inPageProbe(config);

    assert.ok(report.interactive);
    assert.equal(report.interactive.count, 10, 'Total interactive count must reflect all matches');
    assert.equal(report.interactive.items.length, 4, 'Items array must be capped at maxInteractive');
    assert.equal(report.interactive.truncated, true, 'Truncated must be true when matches exceed maxInteractive');

    // All 10 buttons must have received data-agentseye-ref in DOM
    for (let i = 0; i < 10; i++) {
      assert.ok(
        buttons[i].hasAttribute('data-agentseye-ref'),
        `Button ${i} must have data-agentseye-ref assigned`,
      );
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.__agentsEyeRefsV1 = prevRefs;
  }
});

test('inPageProbe: collectImages computes missingAltCount on total elements, not sliced items', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRefs = globalThis.__agentsEyeRefsV1;

  try {
    const images = [
      createMockElement('img', { src: 'img1.png' }), // missing alt
      createMockElement('img', { src: 'img2.png', alt: 'valid alt' }),
      createMockElement('img', { src: 'img3.png' }), // missing alt
      createMockElement('img', { src: 'img4.png', alt: 'another alt' }),
      createMockElement('img', { src: 'img5.png' }), // missing alt
    ];

    const body = createMockElement('body', {}, images);
    const html = createMockElement('html', {}, [body]);

    const allElements = [html, body, ...images];
    const mockDoc = {
      nodeType: 9,
      documentElement: html,
      body,
      querySelectorAll: (sel) => {
        if (sel === 'img') return images;
        if (sel === '*') return allElements;
        return [];
      },
      querySelector: () => null,
      location: { href: 'http://localhost/test' },
      readyState: 'complete',
      contentType: 'text/html',
      characterSet: 'UTF-8',
      compatMode: 'CSS1Compat',
    };

    const mockWin = {
      location: mockDoc.location,
      innerWidth: 1024,
      innerHeight: 768,
      scrollX: 0,
      scrollY: 0,
      getComputedStyle: () => ({
        getPropertyValue: (p) => (p === 'visibility' ? 'visible' : p === 'display' ? 'block' : ''),
        visibility: 'visible',
        display: 'block',
        opacity: '1',
        cursor: 'default',
        position: 'static',
      }),
    };

    globalThis.document = mockDoc;
    globalThis.window = mockWin;

    // Cap at 2 images
    const config = makeProbeConfig({ maxImages: 2 });
    const report = inPageProbe(config);

    assert.ok(report.images);
    assert.equal(report.images.count, 5, 'Total image count is 5');
    assert.equal(report.images.items.length, 2, 'Items capped at maxImages = 2');
    assert.equal(report.images.truncated, true, 'Images marked truncated');
    assert.equal(report.images.missingAltCount, 3, 'missingAltCount must be 3 (all 5 checked), not just sliced items');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.__agentsEyeRefsV1 = prevRefs;
  }
});
