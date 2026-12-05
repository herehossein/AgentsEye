import { createHash } from 'node:crypto';
import { sleep } from '../utils/helpers.js';
import { CdpClient, evaluate } from '../cdp/client.js';
import { waitForSelector } from '../cdp/capture.js';
import { inPageProbe, makeProbeConfig } from '../probes/dom-probe.js';
import { interactionSafety, inPageInteractionProbe } from '../probes/interaction-probe.js';
import { formatInteractiveTreeText } from '../reporting/formatters.js';

export const DOM_CLEANUP_SCRIPT = `(() => {
  try {
    const scrub = (root) => {
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll('[data-agentseye-ref]').forEach((el) => {
        el.removeAttribute('data-agentseye-ref');
      });
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) scrub(el.shadowRoot);
        if (el.tagName === 'IFRAME') {
          try {
            const frameDoc = el.contentDocument || el.contentWindow?.document;
            if (frameDoc) scrub(frameDoc);
            const frameWin = el.contentWindow;
            if (frameWin?.__agentsEyeRefsV1) {
              frameWin.__agentsEyeRefsV1.map?.clear();
              delete frameWin.__agentsEyeRefsV1;
            }
          } catch {}
        }
      });
    };
    scrub(document);
    if (globalThis.__agentsEyeRefsV1) {
      globalThis.__agentsEyeRefsV1.map?.clear();
      delete globalThis.__agentsEyeRefsV1;
    }
  } catch {}
})()`;

export async function cleanupDomRefs(cdp: CdpClient, evaluationOptions: any = {}): Promise<void> {
  try {
    await evaluate(cdp, DOM_CLEANUP_SCRIPT, evaluationOptions);
  } catch {}
}

const DIFF_ARRAY_LIMIT = 50;

function compactActionSnapshot(snapshot: any): any {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    ...(snapshot.documentToken !== undefined ? { documentToken: snapshot.documentToken } : {}),
    ...(snapshot.navigationToken !== undefined
      ? { navigationToken: snapshot.navigationToken }
      : {}),
    ...(snapshot.url !== undefined ? { url: snapshot.url } : {}),
    ...(snapshot.scroll !== undefined ? { scroll: snapshot.scroll } : {}),
    ...(snapshot.scrollContainer !== undefined
      ? { scrollContainer: snapshot.scrollContainer }
      : {}),
    ...(snapshot.viewport !== undefined ? { viewport: snapshot.viewport } : {}),
    nodeCount: Array.isArray(snapshot.nodes) ? snapshot.nodes.length : (snapshot.nodeCount ?? 0),
    truncated: Boolean(snapshot.truncated),
  };
}

export function diffInteractionSnapshots(before: any, after: any): any {
  if (!before || !after) return null;
  const previous = new Map((before.nodes || []).map((node: any) => [node.id, node]));
  const next = new Map((after.nodes || []).map((node: any) => [node.id, node]));
  const added = [...next.values()].filter((node: any) => !previous.has(node.id));
  const removed = [...previous.values()].filter((node: any) => !next.has(node.id));
  const layoutChanged: any[] = [];
  const stateChanged: any[] = [];
  for (const [id, node] of next as any) {
    const old: any = previous.get(id);
    if (!old) continue;
    if (
      ['x', 'y', 'width', 'height'].some(
        (key) => Math.abs((node.rect?.[key] || 0) - (old.rect?.[key] || 0)) > 0.5,
      )
    ) {
      layoutChanged.push({ id, before: old.rect, after: node.rect });
    }
    const changes: Record<string, any> = {};
    const stateKeys = new Set([
      'visible',
      'expanded',
      'selected',
      'display',
      'visibility',
      'position',
      'name',
      'disabled',
      'class',
      'className',
      'aria-expanded',
    ]);
    for (const key of Object.keys(node)) {
      if (!['id', 'rect', 'tag'].includes(key)) stateKeys.add(key);
    }
    for (const key of Object.keys(old)) {
      if (!['id', 'rect', 'tag'].includes(key)) stateKeys.add(key);
    }
    for (const key of stateKeys) {
      if (old[key] !== node[key])
        changes[key] = { before: old[key] ?? null, after: node[key] ?? null };
    }
    if (Object.keys(changes).length) stateChanged.push({ id, changes });
  }

  const getConsoleList = (snap: any) => {
    if (!snap) return [];
    if (Array.isArray(snap.console)) return snap.console;
    if (Array.isArray(snap.console?.entries)) return snap.console.entries;
    if (Array.isArray(snap.events)) return snap.events;
    return [];
  };
  const beforeConsole = getConsoleList(before);
  const afterConsole = getConsoleList(after);
  const maxBeforeConsoleSeq = beforeConsole.reduce(
    (max: number, e: any) => (typeof e?.__seq === 'number' && e.__seq > max ? e.__seq : max),
    0,
  );
  const consoleEvents =
    maxBeforeConsoleSeq > 0
      ? afterConsole.filter(
          (e: any) => typeof e?.__seq === 'number' && e.__seq > maxBeforeConsoleSeq,
        )
      : afterConsole.slice(beforeConsole.length);
  const consoleErrors = consoleEvents.filter((e: any) =>
    ['error', 'assert'].includes(String(e.type || e.level || '').toLowerCase()),
  );
  const consoleWarnings = consoleEvents.filter((e: any) =>
    ['warn', 'warning'].includes(String(e.type || e.level || '').toLowerCase()),
  );

  const beforeUncaught = Array.isArray(before?.errors?.uncaught) ? before.errors.uncaught : [];
  const afterUncaught = Array.isArray(after?.errors?.uncaught) ? after.errors.uncaught : [];
  const maxBeforeUncaughtSeq = beforeUncaught.reduce(
    (max: number, e: any) => (typeof e?.__seq === 'number' && e.__seq > max ? e.__seq : max),
    0,
  );
  const newUncaught =
    maxBeforeUncaughtSeq > 0
      ? afterUncaught.filter(
          (e: any) => typeof e?.__seq === 'number' && e.__seq > maxBeforeUncaughtSeq,
        )
      : afterUncaught.slice(beforeUncaught.length);

  const beforeLogErrors = Array.isArray(before?.errors?.logErrors) ? before.errors.logErrors : [];
  const afterLogErrors = Array.isArray(after?.errors?.logErrors) ? after.errors.logErrors : [];
  const maxBeforeLogSeq = beforeLogErrors.reduce(
    (max: number, e: any) => (typeof e?.__seq === 'number' && e.__seq > max ? e.__seq : max),
    0,
  );
  const newLogErrors =
    maxBeforeLogSeq > 0
      ? afterLogErrors.filter((e: any) => typeof e?.__seq === 'number' && e.__seq > maxBeforeLogSeq)
      : afterLogErrors.slice(beforeLogErrors.length);

  const beforeFlatErrors = Array.isArray(before?.errors) ? before.errors : [];
  const afterFlatErrors = Array.isArray(after?.errors) ? after.errors : [];
  const newFlatErrors = afterFlatErrors.slice(beforeFlatErrors.length);

  const newErrors =
    Array.isArray(before?.errors) || Array.isArray(after?.errors)
      ? [...newFlatErrors, ...consoleErrors]
      : [...newUncaught, ...newLogErrors, ...consoleErrors];

  const urlChanged = Boolean(before.url && after.url && before.url !== after.url);
  const navigationChanged =
    before.documentToken !== after.documentToken ||
    before.navigationToken !== after.navigationToken ||
    urlChanged;
  const windowScrollChanged =
    (before.scroll?.x ?? null) !== (after.scroll?.x ?? null) ||
    (before.scroll?.y ?? null) !== (after.scroll?.y ?? null);
  const sameContainer =
    Boolean(before.scrollContainer?.selector) &&
    before.scrollContainer.selector === after.scrollContainer?.selector;
  const containerScrollChanged = Boolean(
    sameContainer &&
    (before.scrollContainer.x !== after.scrollContainer.x ||
      before.scrollContainer.y !== after.scrollContainer.y),
  );
  const scrollChanged = windowScrollChanged || containerScrollChanged;

  const summary = {
    added: added.length,
    removed: removed.length,
    layoutChanged: layoutChanged.length,
    stateChanged: stateChanged.length,
    navigationChanged,
    scrollChanged,
    urlChanged,
    newErrors: newErrors.length,
    consoleEvents: consoleEvents.length,
  };
  const capped =
    added.length > DIFF_ARRAY_LIMIT ||
    removed.length > DIFF_ARRAY_LIMIT ||
    layoutChanged.length > DIFF_ARRAY_LIMIT ||
    stateChanged.length > DIFF_ARRAY_LIMIT;
  return {
    summary,
    added: added.slice(0, DIFF_ARRAY_LIMIT),
    removed: removed.slice(0, DIFF_ARRAY_LIMIT),
    layoutChanged: layoutChanged.slice(0, DIFF_ARRAY_LIMIT),
    stateChanged: stateChanged.slice(0, DIFF_ARRAY_LIMIT),
    navigationChanged,
    scrollChanged,
    urlChanged,
    console: consoleEvents,
    consoleEvents,
    newErrors,
    newWarnings: consoleWarnings,
    truncated: Boolean(before.truncated || after.truncated || capped),
  };
}

export function interactionKeyDefinition(value: unknown): any {
  const key = String(value);
  const definitions: Record<string, [number, string, string, string?]> = {
    Enter: [13, 'Enter', 'Enter', '\r'],
    Escape: [27, 'Escape', 'Escape'],
    Tab: [9, 'Tab', 'Tab'],
    Space: [32, ' ', 'Space', ' '],
    ArrowLeft: [37, 'ArrowLeft', 'ArrowLeft'],
    ArrowUp: [38, 'ArrowUp', 'ArrowUp'],
    ArrowRight: [39, 'ArrowRight', 'ArrowRight'],
    ArrowDown: [40, 'ArrowDown', 'ArrowDown'],
    Home: [36, 'Home', 'Home'],
    End: [35, 'End', 'End'],
    PageUp: [33, 'PageUp', 'PageUp'],
    PageDown: [34, 'PageDown', 'PageDown'],
  };
  const definition = Object.hasOwn(definitions, key) ? definitions[key] : null;
  if (!definition) return null;
  const [codeNumber, keyName, code, text] = definition;
  return {
    key: keyName,
    code,
    windowsVirtualKeyCode: codeNumber,
    nativeVirtualKeyCode: codeNumber,
    ...(text ? { text, unmodifiedText: text } : {}),
  };
}

export async function performInteractions(
  cdp: CdpClient,
  options: any,
  beforeProbe: any = null,
  captureState: any = null,
): Promise<any> {
  const requested = Array.isArray(options.actions) ? options.actions : [];
  const enabled = Boolean(options.explore || requested.length);
  const warning = options.explore
    ? '--explore clicks UI controls and can have application side effects. Read-only is the default; --allow-destructive only disables the text blacklist, not navigation/submission safeguards.'
    : 'Explicit interactions can have application side effects. Read-only is the default.';
  const telemetry: any = {
    enabled,
    readOnly: !enabled,
    warnings: enabled ? [warning] : [],
    actions: [],
    exploration: {
      enabled: Boolean(options.explore),
      limit: 0,
      attempted: 0,
      performed: 0,
      skipped: [],
      stoppedReason: null,
    },
    beforeSnapshot: null,
    afterSnapshot: null,
    diff: null,
    finalProbe: beforeProbe,
  };
  if (!enabled) return telemetry;
  const getTelemetryState = () => ({
    console: captureState?.console?.entries ? [...captureState.console.entries] : [],
    errors: {
      uncaught: captureState?.errors?.uncaught ? [...captureState.errors.uncaught] : [],
      logErrors: captureState?.errors?.logErrors ? [...captureState.errors.logErrors] : [],
    },
  });
  const evaluationOptions = { ...options, timeoutMs: options.timeoutMs ?? 10_000 };
  const probe = (command: any, timeoutMs = evaluationOptions.timeoutMs) =>
    evaluate(
      cdp,
      `(${inPageInteractionProbe.toString()})(${JSON.stringify({
        ...command,
        allowDestructive: Boolean(options.allowDestructive),
        includeDevOverlay: Boolean(options.includeDevOverlay),
      })}, (${interactionSafety.toString()}))`,
      evaluationOptions,
      { timeoutMs },
    );
  let baseline: any;
  try {
    options.signal?.throwIfAborted();
    baseline = await probe({ op: 'snapshot' });
    const beforeInteractive = beforeProbe?.interactive || null;
    const beforeTreeText = beforeInteractive?.items
      ? formatInteractiveTreeText(beforeInteractive.items)
      : '';
    telemetry.beforeSnapshot = {
      ...baseline,
      interactive: beforeInteractive,
      interactiveTreeText: beforeTreeText,
      ...getTelemetryState(),
    };
    telemetry.afterSnapshot = {
      ...baseline,
      interactive: beforeInteractive,
      interactiveTreeText: beforeTreeText,
      ...getTelemetryState(),
    };
  } catch (error: any) {
    if (options.signal?.aborted) throw error;
    telemetry.warnings.push(
      `Interaction snapshot unavailable; no inputs dispatched: ${error.message}`,
    );
    return telemetry;
  }
  const sameDocument = (snapshot: any) =>
    snapshot &&
    snapshot.documentToken === baseline.documentToken &&
    snapshot.navigationToken === baseline.navigationToken;
  let stop = false;
  let inputSent = false;
  const actionBeforeSnapshots = new WeakMap<any, any>();
  const actionMeta = new WeakMap<
    any,
    {
      startedAt: number;
      beforeCookieDigest: string | null;
      beforeNonStreamingCount: number;
      beforeEntryCount: number;
    }
  >();
  const settleCeilingMs = Math.max(
    0,
    Math.min(30_000, Number.isFinite(options.actionSettleMs) ? options.actionSettleMs : 2_000),
  );
  const flushFrames = () =>
    evaluate(
      cdp,
      `new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(true); } };
        setTimeout(finish, 250);
        if (typeof requestAnimationFrame !== 'function') { setTimeout(finish, 80); return; }
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(finish, 80)));
      })`,
      evaluationOptions,
      { timeoutMs: 2_000, awaitPromise: true },
    ).catch(() => {});
  const run = async (action: any, automatic = false, candidate: any = null) => {
    const record: any = {
      type: action.type,
      value: String(action.value ?? ''),
      automatic,
      status: 'skipped',
      effect: 'none',
      settledAfterMs: 0,
      reason: null,
      target: null,
      after: null,
      diff: null,
    };
    actionBeforeSnapshots.set(record, telemetry.afterSnapshot);
    telemetry.actions.push(record);
    let actionStartedAt = Date.now();
    let preActionActiveIds = new Set<string>(
      captureState?.network?.activeRequests instanceof Map
        ? captureState.network.activeRequests.keys()
        : [],
    );
    let beforeNonStreamingCount = captureState?.nonStreamingStartedCount ?? 0;
    let beforeEntryCount = captureState?.network?.entries?.length ?? 0;
    const capturePreDispatchBaseline = () => {
      actionStartedAt = Date.now();
      preActionActiveIds = new Set<string>(
        captureState?.network?.activeRequests instanceof Map
          ? captureState.network.activeRequests.keys()
          : [],
      );
      beforeNonStreamingCount = captureState?.nonStreamingStartedCount ?? 0;
      beforeEntryCount = captureState?.network?.entries?.length ?? 0;
      const meta = actionMeta.get(record);
      if (meta) {
        meta.startedAt = actionStartedAt;
        meta.beforeNonStreamingCount = beforeNonStreamingCount;
        meta.beforeEntryCount = beforeEntryCount;
      }
    };
    const hasNewNetwork = () =>
      (captureState?.nonStreamingStartedCount ?? 0) > beforeNonStreamingCount ||
      (captureState?.network?.entries?.slice?.(beforeEntryCount) ?? []).some(
        (e: any) =>
          !e?.streaming && e?.resourceType !== 'WebSocket' && e?.resourceType !== 'EventSource',
      );
    const hasPendingPostActionRequest = () => {
      const activeMap = captureState?.network?.activeRequests;
      if (!(activeMap instanceof Map)) return false;
      for (const [reqId, reqInfo] of activeMap.entries()) {
        if (!preActionActiveIds.has(reqId) && !reqInfo?.streaming) return true;
      }
      return false;
    };
    try {
      const live = {
        ...(await probe({ op: 'snapshot' })),
        ...getTelemetryState(),
      };
      actionBeforeSnapshots.set(record, live);
      const beforeCookieDigest = await getOriginCookieDigest(cdp, live?.url, evaluationOptions);
      actionMeta.set(record, {
        startedAt: actionStartedAt,
        beforeCookieDigest,
        beforeNonStreamingCount,
        beforeEntryCount,
      });
      if (!sameDocument(live)) {
        stop = true;
        record.reason = 'Document or URL changed; remaining interactions stopped';
        return;
      }
      if (action.type === 'click' || action.type === 'hover') {
        let target = await probe({
          op: 'target',
          type: action.type,
          selector: action.value,
          id: candidate?.id,
          automatic,
        });
        record.target = target?.target || null;
        if (!sameDocument(target)) {
          stop = true;
          record.reason = 'Document changed';
          return;
        }
        if (target.reason) {
          record.reason = target.reason;
          return;
        }
        options.signal?.throwIfAborted();
        if (action.type === 'hover') capturePreDispatchBaseline();
        inputSent = true;
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          ...target.point,
          button: 'none',
        });
        // Mouse movement itself can expose overlays or replace a target. Never
        // use cached coordinates or resolve a replacement by selector for a click.
        if (action.type === 'click') {
          target = await probe({ op: 'verify', id: target.target.id, automatic });
          if (!sameDocument(target)) {
            stop = true;
            record.reason = 'Document changed during hover';
            return;
          }
          if (target.reason) {
            record.reason = target.reason;
            return;
          }
          options.signal?.throwIfAborted();
          capturePreDispatchBaseline();
          try {
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              ...target.point,
              button: 'left',
              buttons: 1,
              clickCount: 1,
            });
          } finally {
            // Release even if the pressed command fails after delivery.
            await cdp.send(
              'Input.dispatchMouseEvent',
              {
                type: 'mouseReleased',
                ...target.point,
                button: 'left',
                buttons: 0,
                clickCount: 1,
              },
              { signal: undefined },
            );
          }
        }
      } else if (action.type === 'scroll') {
        const valStr = String(action.value ?? '').trim();
        const deltaMatch =
          /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/.exec(
            valStr,
          );
        if (deltaMatch) {
          const deltaX = Number(deltaMatch[1]);
          const deltaY = Number(deltaMatch[2]);
          if (
            ![deltaX, deltaY].every(Number.isFinite) ||
            Math.max(Math.abs(deltaX), Math.abs(deltaY)) > 100_000
          ) {
            record.reason = 'Scroll requires finite X,Y deltas within 100000 pixels';
            return;
          }
          options.signal?.throwIfAborted();
          capturePreDispatchBaseline();
          inputSent = true;
          const cx =
            live.viewport?.visualCenterX ??
            Math.max(0, Math.floor(((live.viewport?.width ?? 800) - 1) / 2));
          const cy =
            live.viewport?.visualCenterY ??
            Math.max(0, Math.floor(((live.viewport?.height ?? 600) - 1) / 2));
          const vvScale =
            typeof live.viewport?.scale === 'number' && live.viewport.scale > 0
              ? live.viewport.scale
              : 1;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: cx,
            y: cy,
            button: 'none',
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: cx,
            y: cy,
            deltaX: deltaX * vvScale,
            deltaY: deltaY * vvScale,
          });
          await flushFrames();
          if (deltaX !== 0 || deltaY !== 0) {
            const afterWheel = await probe({ op: 'snapshot' });
            const windowMoved =
              (afterWheel.scroll?.x ?? 0) !== (live.scroll?.x ?? 0) ||
              (afterWheel.scroll?.y ?? 0) !== (live.scroll?.y ?? 0);
            const sameContainer =
              Boolean(live.scrollContainer?.selector) &&
              live.scrollContainer.selector === afterWheel.scrollContainer?.selector;
            const containerMoved = Boolean(
              sameContainer &&
              ((afterWheel.scrollContainer?.x ?? 0) !== (live.scrollContainer?.x ?? 0) ||
                (afterWheel.scrollContainer?.y ?? 0) !== (live.scrollContainer?.y ?? 0)),
            );
            if (!windowMoved && !containerMoved) {
              const fb = await probe({ op: 'scrollBy', deltaX, deltaY });
              if (!sameDocument(fb)) {
                stop = true;
                record.reason = 'Document changed';
                return;
              }
              if (fb?.blockedByOverflow) {
                record.reason = fb.reason || 'Scrolling is blocked by overflow: hidden/clip';
                return;
              }
              if (fb?.atBoundary) {
                record.reason = fb.reason || 'Already at scroll boundary or no scrollable overflow';
                telemetry.warnings.push(`Scroll (${deltaX},${deltaY}) skipped: ${record.reason}`);
                return;
              }
              if (fb?.status === 'applied') {
                if (fb.target) record.target = { selector: fb.target };
                await flushFrames();
              }
            }
          }
        } else {
          options.signal?.throwIfAborted();
          capturePreDispatchBaseline();
          const scrollRes = await probe({
            op: 'scrollIntoView',
            selector: valStr,
          });
          if (!sameDocument(scrollRes)) {
            stop = true;
            record.reason = 'Document changed';
            return;
          }
          if (scrollRes.reason) {
            record.reason = scrollRes.reason;
            return;
          }
          record.target = scrollRes.target || null;
          inputSent = true;
          await flushFrames();
        }
      } else if (action.type === 'key') {
        const definition = interactionKeyDefinition(action.value);
        if (!definition) {
          record.reason =
            'Unsupported key; only navigation keys, Enter, Space, Tab and Escape are accepted';
          return;
        }
        const keySafety = await probe({ op: 'keySafety', key: action.value });
        if (!sameDocument(keySafety)) {
          stop = true;
          record.reason = 'Document changed';
          return;
        }
        if (keySafety.reason) {
          record.reason = keySafety.reason;
          return;
        }
        options.signal?.throwIfAborted();
        capturePreDispatchBaseline();
        inputSent = true;
        const { text: _text, unmodifiedText: _unmodifiedText, ...release } = definition;
        try {
          await cdp.send('Input.dispatchKeyEvent', {
            type: definition.text ? 'keyDown' : 'rawKeyDown',
            ...definition,
          });
        } finally {
          await cdp.send(
            'Input.dispatchKeyEvent',
            { type: 'keyUp', ...release },
            { signal: undefined },
          );
        }
      } else {
        record.reason = 'Unsupported interaction type';
        return;
      }
      record.status = 'performed';
      if (action.type !== 'scroll' && settleCeilingMs > 0) {
        await sleep(Math.min(120, settleCeilingMs), options.signal);
        let sawNetwork = hasNewNetwork() || hasPendingPostActionRequest();
        const quickQuietMs = Math.min(250, settleCeilingMs);
        while (Date.now() - actionStartedAt < settleCeilingMs) {
          options.signal?.throwIfAborted();
          if (hasPendingPostActionRequest()) {
            sawNetwork = true;
            await sleep(
              Math.min(50, Math.max(1, settleCeilingMs - (Date.now() - actionStartedAt))),
              options.signal,
            );
            continue;
          }
          if (sawNetwork) {
            await sleep(
              Math.min(80, Math.max(0, settleCeilingMs - (Date.now() - actionStartedAt))),
              options.signal,
            );
            if (hasPendingPostActionRequest()) continue;
            break;
          }
          const currentTelemetry = getTelemetryState();
          const beforeTelemetry = actionBeforeSnapshots.get(record);
          const hasNewInMemoryTelemetry =
            currentTelemetry.console.length > (beforeTelemetry?.console?.length ?? 0) ||
            currentTelemetry.errors.uncaught.length >
              (beforeTelemetry?.errors?.uncaught?.length ?? 0);
          if (hasNewInMemoryTelemetry || Date.now() - actionStartedAt >= quickQuietMs) break;
          await sleep(
            Math.min(50, Math.max(1, settleCeilingMs - (Date.now() - actionStartedAt))),
            options.signal,
          );
          if (hasNewNetwork() || hasPendingPostActionRequest()) sawNetwork = true;
        }
      }
    } catch (error: any) {
      record.status = 'failed';
      record.reason = error.message;
      // An uncertain dispatch must never be followed by more automatic inputs.
      stop = true;
      if (options.signal?.aborted) throw error;
    } finally {
      try {
        const beforeSnap = actionBeforeSnapshots.get(record) ?? telemetry.afterSnapshot;
        const afterFull = {
          ...(await probe({ op: 'snapshot' })),
          ...getTelemetryState(),
        };
        record.after = compactActionSnapshot(afterFull);
        record.diff = diffInteractionSnapshots(beforeSnap, afterFull);
        const meta = actionMeta.get(record);
        const afterCookieDigest = await getOriginCookieDigest(
          cdp,
          afterFull?.url ?? beforeSnap?.url,
          evaluationOptions,
        );
        record.settledAfterMs = Math.max(0, Date.now() - (meta?.startedAt ?? actionStartedAt));
        record.effect = computeActionEffect({
          diff: record.diff,
          beforeCookieDigest: meta?.beforeCookieDigest ?? null,
          afterCookieDigest,
          beforeStorageDigest: beforeSnap?.storageDigest,
          afterStorageDigest: afterFull?.storageDigest,
          networkChanged: hasNewNetwork(),
        });
        if (record.status === 'performed' && record.effect === 'none') {
          record.note = `performed; no observable change within ${record.settledAfterMs} ms — verify with a follow-up run`;
        }
        telemetry.afterSnapshot = afterFull;
        if (!sameDocument(afterFull)) {
          stop = true;
          telemetry.warnings.push(
            'Interaction changed the document or URL; remaining inputs were stopped.',
          );
        }
      } catch (error: any) {
        telemetry.warnings.push(`Post-interaction snapshot unavailable: ${error.message}`);
        stop = true;
      }
    }
  };
  try {
    if (requested.length > 50)
      telemetry.warnings.push('Explicit actions capped at 50 per inspection.');
    for (const action of requested.slice(0, 50)) {
      options.signal?.throwIfAborted();
      if (stop) break;
      await run(action);
    }
    if (options.explore && !stop) {
      const limit = Math.max(
        0,
        Math.min(50, Number.isFinite(options.maxExplore) ? Math.floor(options.maxExplore) : 8),
      );
      telemetry.exploration.limit = limit;
      const visited = new Set<string>();
      for (let i = 0; i < limit && !stop; i += 1) {
        options.signal?.throwIfAborted();
        let scan: any;
        try {
          scan = await probe({ op: 'scan' });
        } catch (error: any) {
          telemetry.warnings.push(`Exploration scan failed: ${error.message}`);
          stop = true;
          break;
        }
        if (!sameDocument(scan)) {
          stop = true;
          break;
        }
        for (const skipped of scan.skipped || []) {
          if (
            !telemetry.exploration.skipped.some(
              (item: any) => item.target.id === skipped.target.id,
            ) &&
            telemetry.exploration.skipped.length < 100
          ) {
            telemetry.exploration.skipped.push(skipped);
          }
        }
        const candidate = scan.candidates.find((item: any) => !visited.has(item.id));
        if (!candidate) break;
        visited.add(candidate.id);
        telemetry.exploration.attempted += 1;
        await run({ type: 'click', value: candidate.name || candidate.tag }, true, candidate);
        if (telemetry.actions.at(-1)?.status === 'performed') telemetry.exploration.performed += 1;
      }
    }
    const lastAction = telemetry.actions.at(-1);
    options.signal?.throwIfAborted();
    if (
      options.waitAfter &&
      !stop &&
      lastAction?.status === 'performed' &&
      telemetry.actions.some((action: any) => !action.automatic && action.status === 'performed')
    ) {
      let waitWarning: string | null = null;
      try {
        const found = await waitForSelector(
          cdp,
          options.waitAfter,
          evaluationOptions,
          async (timeoutMs) => {
            if (!sameDocument(await probe({ op: 'context' }, timeoutMs)))
              throw new Error('Document or URL changed');
          },
        );
        if (!found)
          waitWarning = options.waitVisible
            ? `--wait-after selector did not become visible before timeout: ${options.waitAfter}`
            : `--wait-after selector did not appear before timeout: ${options.waitAfter}`;
      } catch (error: any) {
        if (options.signal?.aborted) throw error;
        waitWarning = `--wait-after stopped: ${error.message}`;
      }
      options.signal?.throwIfAborted();
      try {
        const afterFull = {
          ...(await probe({ op: 'snapshot' })),
          ...getTelemetryState(),
        };
        const beforeSnap = actionBeforeSnapshots.get(lastAction) ?? telemetry.beforeSnapshot;
        lastAction.after = compactActionSnapshot(afterFull);
        lastAction.diff = diffInteractionSnapshots(beforeSnap, afterFull);
        const meta = actionMeta.get(lastAction);
        if (meta) {
          const afterCookieDigest = await getOriginCookieDigest(
            cdp,
            afterFull?.url ?? beforeSnap?.url,
            evaluationOptions,
          );
          const networkChanged =
            (captureState?.nonStreamingStartedCount ?? 0) > meta.beforeNonStreamingCount ||
            (captureState?.network?.entries?.slice?.(meta.beforeEntryCount) ?? []).some(
              (e: any) =>
                !e?.streaming &&
                e?.resourceType !== 'WebSocket' &&
                e?.resourceType !== 'EventSource',
            );
          lastAction.effect = computeActionEffect({
            diff: lastAction.diff,
            beforeCookieDigest: meta.beforeCookieDigest,
            afterCookieDigest,
            beforeStorageDigest: beforeSnap?.storageDigest,
            afterStorageDigest: afterFull?.storageDigest,
            networkChanged,
          });
          lastAction.settledAfterMs = Math.max(0, Date.now() - meta.startedAt);
          if (lastAction.effect === 'none') {
            lastAction.note = `performed; no observable change within ${lastAction.settledAfterMs} ms — verify with a follow-up run`;
          } else {
            delete lastAction.note;
          }
        }
        telemetry.afterSnapshot = afterFull;
        if (!sameDocument(afterFull)) {
          stop = true;
          // Navigation can race the final negative selector poll at the deadline.
          waitWarning = '--wait-after stopped: Document or URL changed';
          telemetry.warnings.push(
            'Interaction changed the document or URL; remaining inputs were stopped.',
          );
        }
      } catch (error: any) {
        if (options.signal?.aborted) throw error;
        waitWarning = `--wait-after stopped: Post-wait interaction snapshot unavailable: ${error.message}`;
        stop = true;
      }
      if (waitWarning) telemetry.warnings.push(waitWarning);
    }
    if (stop)
      telemetry.exploration.stoppedReason =
        'Stopped after navigation, document replacement, or an uncertain interaction';
    telemetry.diff = diffInteractionSnapshots(telemetry.beforeSnapshot, telemetry.afterSnapshot);
    if (telemetry.beforeSnapshot) {
      delete telemetry.beforeSnapshot.console;
      delete telemetry.beforeSnapshot.errors;
      delete telemetry.beforeSnapshot.storageDigest;
    }
    if (telemetry.afterSnapshot) {
      delete telemetry.afterSnapshot.console;
      delete telemetry.afterSnapshot.errors;
      delete telemetry.afterSnapshot.storageDigest;
    }
    if (inputSent && beforeProbe) {
      options.signal?.throwIfAborted();
      try {
        telemetry.finalProbe = await evaluate(
          cdp,
          `(${inPageProbe.toString()})(${JSON.stringify(makeProbeConfig(options))})`,
          evaluationOptions,
          { timeoutMs: Math.max(evaluationOptions.timeoutMs, 45_000) },
        );
        if (telemetry.finalProbe?.interactive) {
          telemetry.afterSnapshot = {
            ...telemetry.afterSnapshot,
            interactive: telemetry.finalProbe.interactive,
            interactiveTreeText: formatInteractiveTreeText(
              telemetry.finalProbe.interactive.items || [],
            ),
          };
        }
      } catch (error: any) {
        if (options.signal?.aborted) throw error;
        telemetry.warnings.push(`Final DOM probe unavailable: ${error.message}`);
      }
    }
  } finally {
    if (telemetry.beforeSnapshot) {
      delete telemetry.beforeSnapshot.console;
      delete telemetry.beforeSnapshot.errors;
      delete telemetry.beforeSnapshot.storageDigest;
    }
    if (telemetry.afterSnapshot) {
      delete telemetry.afterSnapshot.console;
      delete telemetry.afterSnapshot.errors;
      delete telemetry.afterSnapshot.storageDigest;
    }
    await cleanupDomRefs(cdp, { ...evaluationOptions, signal: undefined });
  }
  return telemetry;
}

async function getOriginCookieDigest(
  cdp: CdpClient,
  url: unknown,
  evaluationOptions: any,
): Promise<string | null> {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await cdp.send(
      'Network.getCookies',
      { urls: [url] },
      {
        timeoutMs: Math.min(evaluationOptions.timeoutMs ?? 2_000, 1_500),
        signal: evaluationOptions.signal,
      },
    );
    if (!Array.isArray(res?.cookies)) return null;
    const hash = createHash('sha256');
    const normalized = res.cookies
      .map(
        (c: any) =>
          `${c?.domain ?? ''}\0${c?.path ?? ''}\0${c?.name ?? ''}\0${c?.value ?? ''}\0${c?.expires ?? ''}\0${Boolean(c?.httpOnly)}\0${Boolean(c?.secure)}\0${c?.sameSite ?? ''}`,
      )
      .sort();
    for (const row of normalized) hash.update(`${row}\n`);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

type ActionEffect = 'navigation' | 'storage' | 'dom' | 'network' | 'none';

function computeActionEffect({
  diff,
  beforeCookieDigest,
  afterCookieDigest,
  beforeStorageDigest,
  afterStorageDigest,
  networkChanged,
}: {
  diff: any;
  beforeCookieDigest: string | null;
  afterCookieDigest: string | null;
  beforeStorageDigest?: string;
  afterStorageDigest?: string;
  networkChanged: boolean;
}): ActionEffect {
  if (diff?.navigationChanged || diff?.urlChanged) return 'navigation';
  const cookieChanged =
    beforeCookieDigest !== null &&
    afterCookieDigest !== null &&
    beforeCookieDigest !== afterCookieDigest;
  const webStorageChanged = Boolean(
    beforeStorageDigest && afterStorageDigest && beforeStorageDigest !== afterStorageDigest,
  );
  if (cookieChanged || webStorageChanged) return 'storage';
  const s = diff?.summary;
  if (
    (s?.added ?? 0) > 0 ||
    (s?.removed ?? 0) > 0 ||
    (s?.layoutChanged ?? 0) > 0 ||
    (s?.stateChanged ?? 0) > 0 ||
    diff?.scrollChanged
  ) {
    return 'dom';
  }
  if (networkChanged) return 'network';
  return 'none';
}
