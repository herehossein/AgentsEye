import test from 'node:test';
import assert from 'node:assert/strict';
import { performInteractions, inspectPage, parseArgs } from '../../dist/agentsEye.mjs';

function createMockCdp() {
  const sent = [];
  const listeners = new Map();
  return {
    sent,
    on(method, handler) {
      listeners.set(method, handler);
      return () => listeners.delete(method);
    },
    async send(method, params = {}) {
      sent.push({ method, params });
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', url: 'http://127.0.0.1/' } } };
      }
      if (method === 'Page.navigate') {
        listeners.get('Page.loadEventFired')?.({});
        return { frameId: 'main' };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'perf-observer-test-id' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = params.expression || '';
        if (expr === 'location.href') {
          return { result: { value: 'http://127.0.0.1/' } };
        }
        if (expr.includes('"op":"snapshot"')) {
          return {
            result: {
              value: {
                documentToken: 'doc-token-1',
                navigationToken: 'nav-token-1',
                nodes: [{ id: '1', tag: 'button', text: 'Click me' }],
                nodeCount: 1,
              },
            },
          };
        }
        if (expr.includes('"op":"target"') || expr.includes('"op":"verify"')) {
          return {
            result: {
              value: {
                documentToken: 'doc-token-1',
                navigationToken: 'nav-token-1',
                target: { id: '1', tag: 'button', text: 'Click me' },
                point: { x: 100, y: 100 },
              },
            },
          };
        }
        return {
          result: {
            value: {
              page: { url: 'http://127.0.0.1/', title: 'Action Telemetry Test' },
              dom: { stats: { elementNodes: 1 }, truncated: false },
              interactive: { count: 1, items: [{ ref: '@e1', tag: 'button', text: 'Click me' }], truncated: false },
              issues: [],
              warnings: [],
            },
          },
        };
      }
      return {};
    },
  };
}

test('performInteractions captures live console and errors into action diff without leaking snapshot arrays', async () => {
  const cdp = createMockCdp();

  const captureState = {
    console: {
      entries: [
        { type: 'log', text: 'Initial boot log', timestamp: 100 },
      ],
    },
    errors: {
      uncaught: [],
      logErrors: [],
    },
  };

  const options = {
    actions: [{ type: 'click', value: '@e1' }],
    timeoutMs: 2000,
  };

  // Simulate an uncaught error and a console.error firing during interaction
  const originalSend = cdp.send.bind(cdp);
  cdp.send = async (method, params, opts) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      captureState.console.entries.push({
        type: 'error',
        text: 'Action triggered console.error',
        timestamp: 200,
      });
      captureState.errors.uncaught.push({
        message: 'Uncaught TypeError: cannot read properties of undefined',
        timestamp: 201,
      });
    }
    return originalSend(method, params, opts);
  };

  const telemetry = await performInteractions(
    cdp,
    options,
    { interactive: { items: [{ ref: '@e1', tag: 'button' }] } },
    captureState,
  );

  assert.equal(telemetry.actions.length, 1);
  const action = telemetry.actions[0];
  assert.equal(action.status, 'performed');
  assert.ok(action.diff, 'Action must produce a diff');

  // Verify consoleEvents and newErrors captured in per-action diff
  assert.equal(action.diff.summary.consoleEvents, 1);
  assert.equal(action.diff.consoleEvents.length, 1);
  assert.equal(action.diff.consoleEvents[0].text, 'Action triggered console.error');

  assert.equal(action.diff.summary.newErrors, 2); // 1 uncaught error + 1 console error
  assert.equal(action.diff.newErrors.length, 2);

  // Verify run-level diff also reflects these errors
  assert.ok(telemetry.diff);
  assert.equal(telemetry.diff.summary.consoleEvents, 1);
  assert.equal(telemetry.diff.summary.newErrors, 2);

  // Verify payload bloat prevention: beforeSnapshot and afterSnapshot do NOT leak console/errors
  assert.equal(telemetry.beforeSnapshot.console, undefined);
  assert.equal(telemetry.beforeSnapshot.errors, undefined);
  assert.equal(telemetry.afterSnapshot.console, undefined);
  assert.equal(telemetry.afterSnapshot.errors, undefined);
});

test('inspectPage disposes PerformanceObserver script and cleans up interactions.finalProbe', async () => {
  const cdp = createMockCdp();
  const options = parseArgs([
    'http://127.0.0.1/',
    '--quiet',
    '--wait-ms', '0',
    '--no-network-idle',
    '--click', '@e1',
  ]);

  const report = await inspectPage(cdp, options, {
    browserMode: 'managed',
    profileId: 'perf-test-profile',
    profileDirectory: '/fixture/profile',
  });

  assert.ok(report);

  // Check that interactions.finalProbe was cleaned up
  if (report.interactions) {
    assert.equal(report.interactions.finalProbe, undefined);
  }

  // Check that Page.removeScriptToEvaluateOnNewDocument was dispatched with identifier
  const removalCommand = cdp.sent.find(
    (cmd) => cmd.method === 'Page.removeScriptToEvaluateOnNewDocument',
  );
  assert.ok(removalCommand, 'Page.removeScriptToEvaluateOnNewDocument must be sent in inspectPage finally');
  assert.equal(removalCommand.params.identifier, 'perf-observer-test-id');
});
