// @ts-nocheck
export function interactionSafety(
  target,
  allowDestructive = false,
  automatic = false,
  actionType = 'click',
) {
  if (!target) return 'Target not found';
  if (!target.connected) return 'Target is stale or detached';
  if (!target.visible) return 'Target is hidden or outside the viewport';
  if (target.disabled) return 'Target or its ancestor is disabled/inert';
  if (actionType !== 'hover' && target.navigation)
    return 'Links and navigation controls are never clicked';
  if (target.submission) {
    return actionType === 'hover'
      ? 'Form submission/reset controls are never hovered'
      : 'Form submission/reset controls are never clicked';
  }
  if (target.file) return 'File controls are never clicked';
  if (target.editable) return 'Editable and value-changing form controls are not explored';
  const label = String(target.safetyText || target.name || '')
    .normalize('NFKC')
    .replace(/[‌‍_-]/g, ' ');
  if (
    !allowDestructive &&
    /\b(?:delete|remove|clear|drop|purge|destroy|wipe|format|pay|payment|purchase|buy|order|checkout|logout|sign\s*out|log\s*out|submit|send|save|confirm|reset|discard|unsubscribe|cancel\s*(?:subscription|membership|plan|account))\b|حذف|پاک|پرداخت|خرید|سفارش|خروج|ارسال|ذخیره|تایید|تأیید|لغو|نابود|پاکسازی/i.test(
      label,
    )
  ) {
    return 'Potentially destructive action blocked by text safety policy';
  }
  if (automatic && !target.toggle) return 'Not a recognized UI toggle';
  return null;
}

// This is serialized into the page. References live in a WeakMap/Map rather than

export function inPageInteractionProbe(command, safety) {
  const slot = '__agentsEyeInteractionsV1';
  let state = globalThis[slot];
  if (!state || state.document !== document) {
    state = {
      document,
      ids: new WeakMap(),
      targets: new Map(),
      nextId: 0,
      token: `doc_${Math.round(performance.timeOrigin).toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
      href: location.href,
      navigation: 0,
    };
    Object.defineProperty(globalThis, slot, { value: state, configurable: true });
  }
  if (state.href !== location.href) {
    state.href = location.href;
    state.navigation += 1;
  }
  const context = {
    documentToken: state.token,
    navigationToken: state.navigation,
    url: `${location.origin}${location.pathname}`,
  };
  if (command.op === 'context') return context;
  const isDevOverlayHost = (el) => {
    const tag = el?.tagName?.toLowerCase?.();
    return tag === 'nextjs-portal' || tag === 'vite-error-overlay';
  };
  const roots = [document];
  const elements = [];
  for (let i = 0; i < roots.length && elements.length < 5000; i += 1) {
    if (typeof roots[i].querySelectorAll !== 'function') continue;
    for (const el of roots[i].querySelectorAll('*')) {
      if (!command.includeDevOverlay && isDevOverlayHost(el)) continue;
      elements.push(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.tagName === 'IFRAME') {
        try {
          const doc = el.contentDocument || el.contentWindow?.document;
          if (doc && !roots.includes(doc)) roots.push(doc);
        } catch {}
      }
      if (elements.length >= 5000) break;
    }
  }
  const parent = (el) => {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode?.();
    if (root?.host) return root.host;
    try {
      return el.ownerDocument?.defaultView?.frameElement || null;
    } catch {
      return null;
    }
  };
  const ancestors = (el) => {
    const list = [];
    for (let node = el; node; node = parent(node)) list.push(node);
    return list;
  };
  const insideDevOverlay = (el) => ancestors(el).some(isDevOverlayHost);
  const filteredElements = command.includeDevOverlay
    ? elements
    : elements.filter((el) => !insideDevOverlay(el));
  elements.length = 0;
  elements.push(...filteredElements);
  const frameCache = new Map();
  const topView = typeof window !== 'undefined' ? window : globalThis;
  const frameSpace = (view, depth = 0) => {
    if (!view || view === topView) return { x: 0, y: 0, sx: 1, sy: 1 };
    if (frameCache.has(view)) return frameCache.get(view);
    if (depth >= 50) return null;
    try {
      const frame = view.frameElement;
      if (!frame) return null;
      const parentSpace = frameSpace(frame.ownerDocument?.defaultView, depth + 1);
      if (!parentSpace) return null;
      const box = frame.getBoundingClientRect();
      const sx = frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight > 0 ? box.height / frame.offsetHeight : 1;
      const space = {
        x: parentSpace.x + (box.left + (frame.clientLeft || 0) * sx) * parentSpace.sx,
        y: parentSpace.y + (box.top + (frame.clientTop || 0) * sy) * parentSpace.sy,
        sx: parentSpace.sx * sx,
        sy: parentSpace.sy * sy,
      };
      frameCache.set(view, space);
      return space;
    } catch {
      return null;
    }
  };
  const rectOf = (el) => {
    const rect = el.getBoundingClientRect();
    const space = frameSpace(el.ownerDocument?.defaultView);
    if (!space) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const left = typeof rect.left === 'number' ? rect.left : rect.x;
    const top = typeof rect.top === 'number' ? rect.top : rect.y;
    return {
      x: left * space.sx + space.x,
      y: top * space.sy + space.y,
      width: rect.width * space.sx,
      height: rect.height * space.sy,
    };
  };
  const nameOf = (el) => {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) return '';
    const labelledBy = el.getAttribute('aria-labelledby');
    const labelledText = labelledBy
      ? labelledBy
          .split(/\s+/)
          .map((id) => el.getRootNode().getElementById?.(id)?.textContent || '')
          .join(' ')
      : '';
    return (
      el.getAttribute('aria-label') ||
      labelledText ||
      el.getAttribute('title') ||
      (el.tagName === 'INPUT' ? '' : el.textContent) ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
  };
  const describeSelector = (el) => {
    if (!el || !el.tagName) return 'unknown';
    const tag = el.tagName.toLowerCase();
    const idVal = el.id || el.getAttribute?.('id');
    const id = idVal ? `#${idVal}` : '';
    let classes = '';
    const classVal =
      typeof el.className === 'string' ? el.className : el.getAttribute?.('class') || '';
    if (classVal && classVal.trim()) {
      classes = '.' + classVal.trim().split(/\s+/).slice(0, 2).join('.');
    } else if (el.classList && el.classList.length > 0) {
      classes = '.' + Array.from(el.classList).slice(0, 2).join('.');
    }
    return `${tag}${id}${classes}`;
  };
  const viewportScrollInfo = () => {
    const rootEl = document.scrollingElement || document.documentElement;
    const docStyle = document.documentElement ? getComputedStyle(document.documentElement) : null;
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    const docOvX = docStyle?.overflowX || 'visible';
    const docOvY = docStyle?.overflowY || 'visible';
    const effectiveOvX = docOvX !== 'visible' ? docOvX : bodyStyle?.overflowX || 'visible';
    const effectiveOvY = docOvY !== 'visible' ? docOvY : bodyStyle?.overflowY || 'visible';
    const sx =
      typeof scrollX !== 'undefined'
        ? scrollX
        : typeof window !== 'undefined'
          ? (window.scrollX ?? 0)
          : 0;
    const sy =
      typeof scrollY !== 'undefined'
        ? scrollY
        : typeof window !== 'undefined'
          ? (window.scrollY ?? 0)
          : 0;
    return {
      x: sx,
      y: sy,
      maxX: Math.max(0, (rootEl?.scrollWidth || 0) - innerWidth),
      maxY: Math.max(0, (rootEl?.scrollHeight || 0) - innerHeight),
      overflowX: effectiveOvX,
      overflowY: effectiveOvY,
    };
  };
  const getVisualCenterAndScale = () => {
    const vv = typeof visualViewport !== 'undefined' && visualViewport ? visualViewport : null;
    const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 800;
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 600;
    const rawCx = vv ? vv.offsetLeft + vv.width / 2 : vw / 2;
    const rawCy = vv ? vv.offsetTop + vv.height / 2 : vh / 2;
    const cx = Math.max(0, Math.min(vw - 1, Math.round(rawCx)));
    const cy = Math.max(0, Math.min(vh - 1, Math.round(rawCy)));
    const scale = vv && typeof vv.scale === 'number' && vv.scale > 0 ? vv.scale : 1;
    return { cx, cy, scale };
  };
  const findScrollContainerAtCenter = () => {
    const { cx, cy } = getVisualCenterAndScale();
    let hit = document.elementFromPoint?.(cx, cy) || null;
    let curX = cx;
    let curY = cy;
    while (hit) {
      if (hit.shadowRoot) {
        const deeper = hit.shadowRoot.elementFromPoint?.(curX, curY);
        if (!deeper || deeper === hit) break;
        hit = deeper;
        continue;
      }
      if (hit.tagName === 'IFRAME') {
        try {
          const frameDoc = hit.contentDocument;
          if (!frameDoc) break;
          const box = hit.getBoundingClientRect();
          const style = getComputedStyle(hit);
          const borderLeft = parseFloat(style.borderLeftWidth) || 0;
          const borderTop = parseFloat(style.borderTopWidth) || 0;
          const localX = curX - box.left - borderLeft;
          const localY = curY - box.top - borderTop;
          const deeper = frameDoc.elementFromPoint(localX, localY);
          if (!deeper || deeper === hit) break;
          hit = deeper;
          curX = localX;
          curY = localY;
          continue;
        } catch {
          break;
        }
      }
      break;
    }
    const rootEl = document.scrollingElement || document.documentElement;
    for (let el = hit; el && el !== document.documentElement; el = parent(el)) {
      if (el === rootEl || !el.tagName) continue;
      const st = getComputedStyle(el);
      const scrollableY =
        /(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const scrollableX =
        /(auto|scroll|overlay)/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (scrollableY || scrollableX) {
        return {
          element: el,
          info: {
            selector: describeSelector(el),
            x: el.scrollLeft,
            y: el.scrollTop,
            maxX: Math.max(0, el.scrollWidth - el.clientWidth),
            maxY: Math.max(0, el.scrollHeight - el.clientHeight),
            overflowX: st.overflowX,
            overflowY: st.overflowY,
          },
        };
      }
    }
    return null;
  };
  const describe = (el) => {
    if (!state.ids.has(el)) {
      const id = `${state.token}:${++state.nextId}`;
      state.ids.set(el, id);
      state.targets.set(id, el);
      // Keep strong references bounded; evicted candidates safely become stale.
      if (state.targets.size > 6000) state.targets.delete(state.targets.keys().next().value);
    }
    const chain = ancestors(el);
    const rect = rectOf(el);
    const style = getComputedStyle(el);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const type = (el.type || el.getAttribute('type') || '').toLowerCase();
    const name = nameOf(el);
    const expanded = el.getAttribute('aria-expanded');
    const popup = el.getAttribute('aria-haspopup');
    const button = tag === 'button' || role === 'button' || (tag === 'input' && type === 'button');
    const summary = tag === 'summary' && parent(el)?.tagName === 'DETAILS';
    const toggle =
      summary ||
      role === 'tab' ||
      (button &&
        (expanded === 'true' ||
          expanded === 'false' ||
          ['true', 'menu', 'listbox', 'dialog', 'tree', 'grid'].includes(popup) ||
          /^(?:(?:open|close|toggle|show|hide|expand|collapse)\s+)?(?:menu|navigation|dropdown|accordion|hamburger|sidebar|tabs?|more options)(?:\s|$)|منو|فهرست|باز کردن منو|بستن منو/i.test(
            name,
          )));
    const disabled = chain.some(
      (node) =>
        node.disabled ||
        node.inert ||
        node.hasAttribute('disabled') ||
        node.getAttribute('aria-disabled') === 'true' ||
        node.getAttribute('aria-hidden') === 'true' ||
        node.hasAttribute('inert'),
    );
    const navigation = chain.some(
      (node) =>
        ['A', 'AREA'].includes(node.tagName) ||
        node.hasAttribute('href') ||
        node.hasAttribute('download') ||
        node.getAttribute('role') === 'link',
    );
    const submission = chain.some((node) => {
      const nodeTag = node.tagName.toLowerCase();
      const explicitType = (node.getAttribute?.('type') ?? '').trim().toLowerCase();
      const nodeType = (node.type || explicitType).toLowerCase();
      const hasFormOwner = Boolean(
        node.form || node.closest?.('form') || node.hasAttribute?.('form'),
      );
      return (
        (nodeTag === 'button' &&
          (explicitType === 'submit' ||
            explicitType === 'reset' ||
            node.hasAttribute?.('formaction') ||
            (hasFormOwner && explicitType !== 'button' && nodeType !== 'button'))) ||
        (nodeTag === 'input' && ['submit', 'image', 'reset'].includes(nodeType))
      );
    });
    const file = chain.some(
      (node) =>
        (node.tagName === 'INPUT' && node.type === 'file') ||
        (node.tagName === 'LABEL' && node.control?.type === 'file'),
    );
    const editable = chain.some((node) => {
      const nodeTag = node.tagName?.toLowerCase();
      const nodeType = (node.type || node.getAttribute?.('type') || '').toLowerCase();
      const ctrlType = (node.control?.type || '').toLowerCase();
      return (
        node.isContentEditable ||
        ['textarea', 'select'].includes(nodeTag) ||
        (nodeTag === 'input' && !['button', 'checkbox', 'radio'].includes(nodeType)) ||
        (nodeTag === 'label' &&
          Boolean(node.control) &&
          !['checkbox', 'radio'].includes(ctrlType)) ||
        ['slider', 'spinbutton', 'combobox'].includes(node.getAttribute?.('role'))
      );
    });
    const layoutVisible =
      el.isConnected &&
      el.getClientRects().length > 0 &&
      style.display !== 'none' &&
      style.visibility === 'visible' &&
      Number(style.opacity) > 0 &&
      rect.width > 0 &&
      rect.height > 0 &&
      !chain.some((node) => {
        try {
          const st = getComputedStyle(node);
          return (
            st.display === 'none' || Number(st.opacity) <= 0 || st.contentVisibility === 'hidden'
          );
        } catch {
          return false;
        }
      });
    const visible =
      layoutVisible &&
      rect.x < innerWidth &&
      rect.y < innerHeight &&
      rect.x + rect.width > 0 &&
      rect.y + rect.height > 0;
    return {
      id: state.ids.get(el),
      tag,
      role,
      name: name.slice(0, 180),
      // Use the whole label for safety, not the truncated display name.
      safetyText: [
        name,
        el.textContent || '',
        el.getAttribute('title') || '',
        el.id || '',
        el.getAttribute('name') || '',
        el.getAttribute('aria-label') || '',
      ].join(' '),
      rect,
      connected: Boolean(el.isConnected),
      layoutVisible,
      visible,
      disabled,
      navigation,
      submission,
      file,
      editable,
      toggle,
      expanded,
      selected: el.getAttribute('aria-selected'),
    };
  };
  const publicTarget = (info) => {
    const { safetyText: _safetyText, layoutVisible: _layoutVisible, ...safe } = info;
    return safe;
  };
  if (command.op === 'snapshot') {
    const EXCLUDED_TAGS = new Set([
      'HEAD',
      'META',
      'LINK',
      'TITLE',
      'SCRIPT',
      'STYLE',
      'NOSCRIPT',
      'TEMPLATE',
      'BASE',
      'PATH',
      'G',
      'DEFS',
      'CLIPPATH',
      'LINEARGRADIENT',
      'RADIALGRADIENT',
      'STOP',
      'SYMBOL',
      'USE',
    ]);
    const elementIndexMap = new Map();
    elements.forEach((el, idx) => elementIndexMap.set(el, idx));

    const isPriority = (el) => {
      const tag = el.tagName;
      if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(tag)) return true;
      if (el.hasAttribute?.('data-agentseye-ref')) return true;
      const role = el.getAttribute?.('role');
      if (role === 'dialog' || role === 'alertdialog' || role === 'menu') return true;
      if (tag === 'DIALOG') return true;
      if (el.getAttribute?.('aria-modal') === 'true') return true;
      if (el.hasAttribute?.('aria-expanded')) return true;
      try {
        const pos = el.style?.position || getComputedStyle(el)?.position;
        if (pos === 'fixed' || pos === 'sticky') return true;
      } catch {}
      return false;
    };

    const selected = new Set();
    // Pass 1: Priority elements
    for (const el of elements) {
      if (selected.size >= 500) break;
      if (EXCLUDED_TAGS.has(el.tagName)) continue;
      if (isPriority(el)) {
        selected.add(el);
      }
    }

    // Pass 2: Fill elements
    if (selected.size < 500) {
      for (const el of elements) {
        if (selected.size >= 500) break;
        if (selected.has(el)) continue;
        if (EXCLUDED_TAGS.has(el.tagName)) continue;
        try {
          const style = getComputedStyle(el);
          if (style && style.display === 'none') continue;
        } catch {}
        selected.add(el);
      }
    }

    const sortedElements = Array.from(selected).sort(
      (a, b) => (elementIndexMap.get(a) ?? 0) - (elementIndexMap.get(b) ?? 0),
    );

    const nodes = sortedElements.map((el) => {
      const info = describe(el);
      const style = getComputedStyle(el);
      return {
        id: info.id,
        tag: info.tag,
        role: info.role,
        name:
          ['BUTTON', 'SUMMARY', 'A'].includes(el.tagName) || ['button', 'tab'].includes(info.role)
            ? info.name
            : null,
        rect: info.rect,
        visible: info.visible,
        expanded: info.expanded,
        selected: info.selected,
        display: style.display,
        visibility: style.visibility,
        position: style.position,
      };
    });
    const vpScroll = viewportScrollInfo();
    const container = findScrollContainerAtCenter();
    const vcs = getVisualCenterAndScale();
    const hashStorage = (store) => {
      try {
        if (!store) return '';
        const pairs = [];
        for (let i = 0; i < store.length; i += 1) {
          const k = store.key(i);
          if (k != null) pairs.push(`${k}=${store.getItem(k) ?? ''}`);
        }
        pairs.sort();
        let h = 2166136261;
        const s = pairs.join('\n');
        for (let i = 0; i < s.length; i += 1) {
          h ^= s.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return `${pairs.length}:${s.length}:${(h >>> 0).toString(16)}`;
      } catch {
        return 'err';
      }
    };
    return {
      ...context,
      storageDigest: `${hashStorage(typeof localStorage !== 'undefined' ? localStorage : null)}|${hashStorage(typeof sessionStorage !== 'undefined' ? sessionStorage : null)}`,
      scroll: { x: vpScroll.x, y: vpScroll.y },
      scrollMax: {
        x: vpScroll.maxX,
        y: vpScroll.maxY,
        overflowX: vpScroll.overflowX,
        overflowY: vpScroll.overflowY,
      },
      scrollContainer: container ? container.info : null,
      viewport: {
        width: innerWidth,
        height: innerHeight,
        visualCenterX: vcs.cx,
        visualCenterY: vcs.cy,
        scale: vcs.scale,
      },
      nodes,
      truncated: elements.length > nodes.length,
    };
  }
  if (command.op === 'scrollBy') {
    const dx = Number(command.deltaX) || 0;
    const dy = Number(command.deltaY) || 0;
    const container = findScrollContainerAtCenter();
    if (container) {
      const c = container.info;
      const blockedCX = dx !== 0 && ['hidden', 'clip'].includes(c.overflowX);
      const blockedCY = dy !== 0 && ['hidden', 'clip'].includes(c.overflowY);
      const canCX = !blockedCX && (dx > 0 ? c.x < c.maxX - 0.5 : dx < 0 ? c.x > 0.5 : false);
      const canCY = !blockedCY && (dy > 0 ? c.y < c.maxY - 0.5 : dy < 0 ? c.y > 0.5 : false);
      if (canCX || canCY) {
        container.element.scrollBy({
          left: blockedCX ? 0 : dx,
          top: blockedCY ? 0 : dy,
          behavior: 'instant',
        });
        return {
          ...context,
          status: 'applied',
          mode: 'container',
          target: c.selector,
          blockedByOverflow: false,
          atBoundary: false,
        };
      }
    }
    const vp = viewportScrollInfo();
    const blockedWX = dx !== 0 && ['hidden', 'clip'].includes(vp.overflowX);
    const blockedWY = dy !== 0 && ['hidden', 'clip'].includes(vp.overflowY);
    const canWX = !blockedWX && (dx > 0 ? vp.x < vp.maxX - 0.5 : dx < 0 ? vp.x > 0.5 : false);
    const canWY = !blockedWY && (dy > 0 ? vp.y < vp.maxY - 0.5 : dy < 0 ? vp.y > 0.5 : false);
    if (canWX || canWY) {
      window.scrollBy({
        left: blockedWX ? 0 : dx,
        top: blockedWY ? 0 : dy,
        behavior: 'instant',
      });
      return {
        ...context,
        status: 'applied',
        mode: 'window',
        target: null,
        blockedByOverflow: false,
        atBoundary: false,
      };
    }
    if (blockedWX || blockedWY) {
      return {
        ...context,
        status: 'blocked',
        blockedByOverflow: true,
        atBoundary: false,
        reason: 'Scrolling is blocked by overflow: hidden/clip',
      };
    }
    return {
      ...context,
      status: 'boundary',
      blockedByOverflow: false,
      atBoundary: true,
      reason: 'Already at scroll boundary or no scrollable overflow',
    };
  }
  if (command.op === 'scan') {
    const candidates = [];
    const skipped = [];
    for (const el of elements) {
      if (
        !['BUTTON', 'SUMMARY', 'INPUT'].includes(el.tagName) &&
        !['button', 'tab'].includes(el.getAttribute('role'))
      )
        continue;
      const info = describe(el);
      if (!info.toggle) continue;
      const reason = safety(info, command.allowDestructive, true);
      if (reason) {
        if (skipped.length < 100) skipped.push({ target: publicTarget(info), reason });
      } else if (candidates.length < 100) candidates.push(publicTarget(info));
    }
    return { ...context, candidates, skipped };
  }
  if (command.op === 'keySafety') {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      return {
        ...context,
        reason: command.key === 'Enter' ? 'No safe focused control for Enter' : null,
      };
    }
    let focused = el;
    while (focused) {
      if (focused.shadowRoot?.activeElement) {
        focused = focused.shadowRoot.activeElement;
        continue;
      }
      if (focused.tagName === 'IFRAME') {
        try {
          const docActive = focused.contentDocument?.activeElement;
          if (docActive && docActive !== focused) {
            focused = docActive;
            continue;
          }
        } catch {}
      }
      break;
    }
    const info = describe(focused);
    const escapeOrTab = ['Escape', 'Tab'].includes(command.key);
    const reason = escapeOrTab
      ? null
      : info.editable
        ? 'Key could modify a form control'
        : ['Enter', 'Space'].includes(command.key)
          ? safety(info, command.allowDestructive, false)
          : null;
    return { ...context, reason, target: publicTarget(info) };
  }
  let target = null;
  const isRef = typeof command.selector === 'string' && /^@?e\d+$/i.test(command.selector.trim());
  if (command.id) target = state.targets.get(command.id);
  else if (isRef) {
    const refKey = command.selector.trim();
    const normalizedRef = refKey.startsWith('@')
      ? refKey.toLowerCase()
      : `@${refKey.toLowerCase()}`;
    const rawNum = normalizedRef.replace(/^@e/, '');
    const registry =
      globalThis.__agentsEyeRefsV1 ||
      (typeof window !== 'undefined' ? window.__agentsEyeRefsV1 : undefined);
    if (registry && registry.map) {
      const candidate =
        registry.map.get(normalizedRef) ||
        registry.map.get(refKey) ||
        registry.map.get(rawNum) ||
        registry.map.get(`e${rawNum}`);
      if (candidate && candidate.isConnected) target = candidate;
    }
    if (!target) {
      // Fallback across main document and open shadow roots
      for (const root of roots) {
        if (typeof root.querySelector !== 'function') continue;
        target = root.querySelector(
          `[data-agentseye-ref="${rawNum}"],[data-agentseye-ref="${refKey}"],[data-agentseye-ref="${normalizedRef}"],[data-agentseye-ref="e${rawNum}"]`,
        );
        if (target && target.isConnected) break;
      }
    }
    if (!target || !target.isConnected) {
      return {
        ...context,
        status: 'skipped',
        reason: `Element ref ${refKey} not found or stale`,
      };
    }
  } else {
    try {
      for (const root of roots) {
        target = root.querySelector(command.selector);
        if (target) break;
      }
    } catch {
      return { ...context, reason: 'Invalid CSS selector' };
    }
  }
  if (!target) return { ...context, reason: 'Target not found or stale' };

  if (command.op === 'scrollIntoView') {
    const proto =
      typeof Element !== 'undefined' ? Element.prototype : Object.getPrototypeOf(target);
    const scrollFn = proto?.scrollIntoView || target.scrollIntoView;
    if (typeof scrollFn === 'function') {
      scrollFn.call(target, { behavior: 'instant', block: 'center', inline: 'center' });
    }
    return { ...context, status: 'applied', target: command.selector };
  }
  let info = describe(target);
  if (
    command.op === 'target' &&
    !command.automatic &&
    info.connected &&
    info.layoutVisible &&
    !info.visible
  ) {
    const preSafety = safety(
      { ...info, visible: true },
      command.allowDestructive,
      command.automatic,
      command.type || command.op,
    );
    if (!preSafety) {
      const proto =
        typeof Element !== 'undefined' ? Element.prototype : Object.getPrototypeOf(target);
      const scrollFn = proto?.scrollIntoView || target.scrollIntoView;
      if (typeof scrollFn === 'function') {
        scrollFn.call(target, { block: 'center', inline: 'nearest', behavior: 'instant' });
      }
      info = describe(target);
    }
  }
  const reason = safety(
    info,
    command.allowDestructive,
    command.automatic,
    command.type || command.op,
  );
  if (reason) return { ...context, reason, target: publicTarget(info) };
  const left = Math.max(0, info.rect.x);
  const top = Math.max(0, info.rect.y);
  const right = Math.min(innerWidth, info.rect.x + info.rect.width);
  const bottom = Math.min(innerHeight, info.rect.y + info.rect.height);
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  let hit = document.elementFromPoint(x, y);
  let curX = x;
  let curY = y;
  while (hit) {
    if (hit.shadowRoot) {
      const deeper = hit.shadowRoot.elementFromPoint?.(curX, curY);
      if (!deeper || deeper === hit) break;
      hit = deeper;
      continue;
    }
    if (hit.tagName === 'IFRAME') {
      try {
        const frameDoc = hit.contentDocument;
        if (!frameDoc) break;
        const box = hit.getBoundingClientRect();
        const style = getComputedStyle(hit);
        const borderLeft = parseFloat(style.borderLeftWidth) || 0;
        const borderTop = parseFloat(style.borderTopWidth) || 0;
        const localX = curX - box.left - borderLeft;
        const localY = curY - box.top - borderTop;
        const deeper = frameDoc.elementFromPoint(localX, localY);
        if (!deeper || deeper === hit) break;
        hit = deeper;
        curX = localX;
        curY = localY;
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  const isLabelAssociated = (hitEl, targetEl) => {
    if (!hitEl || !targetEl) return false;
    try {
      const hitLabel = hitEl.closest ? hitEl.closest('label') : null;
      if (hitLabel && (hitLabel.control === targetEl || hitLabel.contains(targetEl))) return true;
      if (targetEl.labels && Array.from(targetEl.labels).some((lbl) => lbl && lbl.contains(hitEl)))
        return true;
      const targetLabel = targetEl.closest ? targetEl.closest('label') : null;
      if (targetLabel && targetLabel.contains(hitEl)) return true;
    } catch {}
    return false;
  };
  const describeBlocker = (el) => {
    if (!el || !el.tagName) return 'unknown';
    const tag = el.tagName.toLowerCase();
    const idVal = el.id || el.getAttribute?.('id');
    const id = idVal ? `#${idVal}` : '';
    let classes = '';
    const classVal =
      typeof el.className === 'string' ? el.className : el.getAttribute?.('class') || '';
    if (classVal && classVal.trim()) {
      classes = '.' + classVal.trim().split(/\s+/).slice(0, 2).join('.');
    } else if (el.classList && el.classList.length > 0) {
      classes = '.' + Array.from(el.classList).slice(0, 2).join('.');
    }
    return `${tag}${id}${classes}`;
  };
  const isHitValid = hit && (ancestors(hit).includes(target) || isLabelAssociated(hit, target));
  if (!isHitValid) {
    const blockerDesc = hit ? describeBlocker(hit) : null;
    return {
      ...context,
      reason: blockerDesc
        ? `Target is covered by <${blockerDesc}> at click point (${Math.round(x)}, ${Math.round(y)})`
        : 'Target is covered or failed hit testing',
      target: publicTarget(info),
    };
  }
  // A clickable descendant may have a different purpose from the selected
  // container. Recheck it too, including its ancestors, before native dispatch.
  const hitInfo = describe(hit);
  const hitReason = safety(hitInfo, command.allowDestructive, false, command.type || command.op);
  if (hitReason && !isLabelAssociated(hit, target))
    return { ...context, reason: hitReason, target: publicTarget(info) };
  return { ...context, reason: null, target: publicTarget(info), point: { x, y } };
}
