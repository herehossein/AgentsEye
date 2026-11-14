import test from 'node:test';
import assert from 'node:assert/strict';
import { inPageInteractionProbe, interactionSafety, DOM_CLEANUP_SCRIPT } from '../../dist/agentsEye.mjs';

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
    closest: (selector) => {
      if (selector === 'label' && tag.toLowerCase() === 'label') return el;
      return null;
    },
    getAttribute: (k) => attrMap.get(k) ?? null,
    hasAttribute: (k) => attrMap.has(k),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    removeAttribute: (k) => attrMap.delete(k),
    getClientRects: () => [{ x: 10, y: 10, width: 100, height: 40 }],
    getBoundingClientRect: () => ({
      x: 10,
      y: 10,
      left: 10,
      top: 10,
      right: 110,
      bottom: 50,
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

test('inPageInteractionProbe: translates coordinates for elements inside same-origin iframe', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRefs = globalThis.__agentsEyeRefsV1;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  try {
    const frameBtn = createMockElement('button', { id: 'frame-btn', 'aria-label': 'Click In Frame' });
    frameBtn.getBoundingClientRect = () => ({
      x: 20,
      y: 30,
      left: 20,
      top: 30,
      right: 120,
      bottom: 70,
      width: 100,
      height: 40,
    });
    frameBtn.getClientRects = () => [frameBtn.getBoundingClientRect()];

    const frameDoc = {
      nodeType: 9,
      querySelectorAll: (sel) => (sel === '*' ? [frameBtn] : []),
      querySelector: (sel) => (sel === '#frame-btn' ? frameBtn : null),
      elementFromPoint: (x, y) => frameBtn,
      defaultView: null,
    };
    frameBtn.ownerDocument = frameDoc;

    const iframeEl = createMockElement('iframe', { id: 'test-frame' }, []);
    iframeEl.getBoundingClientRect = () => ({
      x: 100,
      y: 200,
      left: 100,
      top: 200,
      right: 500,
      bottom: 600,
      width: 400,
      height: 400,
    });
    iframeEl.offsetWidth = 400;
    iframeEl.offsetHeight = 400;
    iframeEl.clientLeft = 2;
    iframeEl.clientTop = 2;
    iframeEl.contentDocument = frameDoc;

    const frameWin = {
      frameElement: iframeEl,
      document: frameDoc,
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        borderLeftWidth: '2px',
        borderTopWidth: '2px',
      }),
    };
    frameDoc.defaultView = frameWin;
    iframeEl.contentWindow = frameWin;

    const mainBody = createMockElement('body', {}, [iframeEl]);
    const mainHtml = createMockElement('html', {}, [mainBody]);
    iframeEl.ownerDocument = null; // will be resolved to top doc

    const topDoc = {
      nodeType: 9,
      documentElement: mainHtml,
      body: mainBody,
      querySelectorAll: (sel) => (sel === '*' ? [mainHtml, mainBody, iframeEl] : []),
      querySelector: (sel) => (sel === 'iframe' ? iframeEl : null),
      elementFromPoint: (x, y) => iframeEl,
      location: { href: 'http://localhost/test', origin: 'http://localhost', pathname: '/test' },
    };
    iframeEl.ownerDocument = topDoc;

    const topWin = {
      innerWidth: 1024,
      innerHeight: 768,
      location: topDoc.location,
      document: topDoc,
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        borderLeftWidth: '0px',
        borderTopWidth: '0px',
      }),
    };

    globalThis.document = topDoc;
    globalThis.window = topWin;
    globalThis.location = topDoc.location;
    globalThis.performance = { timeOrigin: 100 };
    globalThis.innerWidth = 1024;
    globalThis.innerHeight = 768;
    globalThis.getComputedStyle = topWin.getComputedStyle;

    globalThis.__agentsEyeRefsV1 = {
      map: new Map([
        ['@e1', frameBtn],
        ['e1', frameBtn],
      ]),
      document: topDoc,
      nextId: 2,
    };

    const res = inPageInteractionProbe({ selector: '@e1' }, interactionSafety);
    assert.equal(res.reason, null);
    assert.ok(res.point);
    // frameBtn x = 100 (frame.left) + 2 (clientLeft) + 20 (btn.left) = 122
    // frameBtn y = 200 (frame.top) + 2 (clientTop) + 30 (btn.top) = 232
    // center x = 122 + 50 = 172
    // center y = 232 + 20 = 252
    assert.equal(Math.round(res.point.x), 172);
    assert.equal(Math.round(res.point.y), 252);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.__agentsEyeRefsV1 = prevRefs;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('inPageInteractionProbe: keySafety descends into focused iframe activeElement', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  try {
    const input = createMockElement('input', { type: 'text', value: 'hello' });
    input.editable = true;
    input.getClientRects = () => [{ x: 10, y: 10, width: 100, height: 20 }];
    input.getBoundingClientRect = () => ({
      x: 10,
      y: 10,
      left: 10,
      top: 10,
      right: 110,
      bottom: 30,
      width: 100,
      height: 20,
    });

    const iframeDoc = {
      nodeType: 9,
      activeElement: input,
      querySelectorAll: (sel) => (sel === '*' ? [input] : []),
    };
    input.ownerDocument = iframeDoc;

    const iframeEl = createMockElement('iframe', {}, []);
    iframeEl.contentDocument = iframeDoc;

    const topDoc = {
      nodeType: 9,
      activeElement: iframeEl,
      querySelectorAll: () => [iframeEl],
      location: { href: 'http://localhost/test', origin: 'http://localhost', pathname: '/test' },
    };

    globalThis.document = topDoc;
    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    globalThis.location = topDoc.location;
    globalThis.performance = { timeOrigin: 100 };
    globalThis.innerWidth = 1024;
    globalThis.innerHeight = 768;
    globalThis.getComputedStyle = globalThis.window.getComputedStyle;

    const res = inPageInteractionProbe({ op: 'keySafety', key: 'a' }, interactionSafety);
    assert.equal(res.reason, 'Key could modify a form control');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('DOM_CLEANUP_SCRIPT recursively scrubs data-agentseye-ref and ref maps from same-origin iframes', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRefs = globalThis.__agentsEyeRefsV1;

  try {
    const mainBtn = createMockElement('button', { 'data-agentseye-ref': 'e1' });
    const shadowHost = createMockElement('div');
    const shadowBtn = createMockElement('button', { 'data-agentseye-ref': 'e2' });
    const shadowRoot = {
      querySelectorAll: (sel) => {
        if (sel === '[data-agentseye-ref]') return [shadowBtn];
        if (sel === '*') return [shadowBtn];
        return [];
      },
    };
    shadowHost.shadowRoot = shadowRoot;

    const frameBtn = createMockElement('button', { 'data-agentseye-ref': 'e3' });
    const frameDoc = {
      querySelectorAll: (sel) => {
        if (sel === '[data-agentseye-ref]') return [frameBtn];
        if (sel === '*') return [frameBtn];
        return [];
      },
    };

    const frameMap = new Map([['e3', frameBtn]]);
    const frameWin = {
      __agentsEyeRefsV1: { map: frameMap },
      document: frameDoc,
    };

    const iframeEl = createMockElement('iframe', {}, []);
    iframeEl.contentDocument = frameDoc;
    iframeEl.contentWindow = frameWin;

    // A cross-origin iframe throwing SecurityError
    const crossOriginIframe = createMockElement('iframe', {}, []);
    Object.defineProperty(crossOriginIframe, 'contentDocument', {
      get() {
        throw new Error('SecurityError: Blocked a frame with origin from accessing a cross-origin frame');
      },
    });

    const topElements = [mainBtn, shadowHost, iframeEl, crossOriginIframe];
    const topDoc = {
      querySelectorAll: (sel) => {
        if (sel === '[data-agentseye-ref]') return [mainBtn];
        if (sel === '*') return topElements;
        return [];
      },
    };

    globalThis.document = topDoc;
    globalThis.window = { __agentsEyeRefsV1: { map: new Map([['e1', mainBtn], ['e2', shadowBtn]]) } };
    globalThis.__agentsEyeRefsV1 = globalThis.window.__agentsEyeRefsV1;

    // Execute DOM_CLEANUP_SCRIPT via Function
    new Function(DOM_CLEANUP_SCRIPT)();

    assert.equal(mainBtn.hasAttribute('data-agentseye-ref'), false, 'Main document ref must be removed');
    assert.equal(shadowBtn.hasAttribute('data-agentseye-ref'), false, 'Shadow DOM ref must be removed');
    assert.equal(frameBtn.hasAttribute('data-agentseye-ref'), false, 'Iframe ref must be removed');
    assert.equal(frameMap.size, 0, 'Iframe refs map must be cleared');
    assert.equal(frameWin.__agentsEyeRefsV1, undefined, 'Iframe global refs must be deleted');
    assert.equal(globalThis.__agentsEyeRefsV1, undefined, 'Top-level refs must be deleted');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.__agentsEyeRefsV1 = prevRefs;
  }
});
