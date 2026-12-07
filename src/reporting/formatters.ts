import { TOOL_NAME, TOOL_VERSION } from '../config/constants.js';
import { safeJsonStringify, shortText } from '../utils/helpers.js';
import { normalizeControlTokens, wrapContentBoundaries } from '../security/prompt-injection.js';

export function retentionNotice(report: any): string | undefined {
  if (
    report.run?.retention === 'private' ||
    report.run?.browserMode === 'private' ||
    report.environment?.browserMode === 'private' ||
    report.meta?.options?.private
  ) {
    return 'Private report NOT saved; no later show or diff. Re-run with --focus for details.';
  }
  if (report.run?.retention === 'ephemeral' || report.meta?.options?.ephemeral) {
    return 'Ephemeral report scheduled for deletion; no later show or diff. Re-run with --focus for details.';
  }
  return undefined;
}

export function formatDiffText(report: any): string {
  const lines: string[] = [];
  const push = (line = '') => lines.push(line);
  push(`${TOOL_NAME} diff: ${report.before || 'before'} -> ${report.after || 'after'}`);
  const s = report.summary || {};
  const additions =
    (s.added ?? 0) + (s.newErrors ?? 0) + (s.newIssues ?? 0) + (s.newNetworkFailures ?? 0);
  const removals = (s.removed ?? 0) + (s.resolvedNetworkFailures ?? 0);
  const unchanged = s.unchanged ?? 0;
  push(
    `Summary: ${additions} additions, ${removals} removals, ${unchanged} unchanged (+${s.added ?? 0}/-${s.removed ?? 0} dom, ${s.layoutChanged ?? 0} layout, ${s.styleChanged ?? 0} styles, ${s.newErrors ?? 0} new errors, ${s.newIssues ?? 0} new issues, +${s.newNetworkFailures ?? 0}/-${s.resolvedNetworkFailures ?? 0} network failures)`,
  );
  const formatNetDiffLine = (prefix: '+' | '-', item: any) => {
    const detail = item.status != null ? `[${item.status}]` : `[${item.errorText || 'failed'}]`;
    const countSuffix = item.count > 1 ? ` (x${item.count})` : '';
    return `${prefix} [network] ${item.method || 'GET'} ${item.url} ${detail}${countSuffix}`;
  };
  if (report.newNetworkFailures?.length) {
    for (const item of report.newNetworkFailures.slice(0, 20)) push(formatNetDiffLine('+', item));
    if (report.newNetworkFailures.length > 20)
      push(`  … ${report.newNetworkFailures.length - 20} more new network failures`);
  }
  if (report.resolvedNetworkFailures?.length) {
    for (const item of report.resolvedNetworkFailures.slice(0, 20))
      push(formatNetDiffLine('-', item));
    if (report.resolvedNetworkFailures.length > 20)
      push(`  … ${report.resolvedNetworkFailures.length - 20} more resolved network failures`);
  }
  if (report.newIssues?.length) {
    for (const issue of report.newIssues.slice(0, 20))
      push(`+ [${issue.severity || 'issue'}] ${issue.code}: ${issue.message}`);
    if (report.newIssues.length > 20) push(`  … ${report.newIssues.length - 20} more new issues`);
  }
  if (report.newErrors?.length) {
    for (const err of report.newErrors.slice(0, 20))
      push(`+ [error] ${err.text || err.message || safeJsonStringify(err)}`);
    if (report.newErrors.length > 20) push(`  … ${report.newErrors.length - 20} more new errors`);
  }
  if (report.added?.length) {
    for (const el of report.added.slice(0, 20)) push(`+ ${el.selector || el.key || 'node'}`);
    if (report.added.length > 20) push(`  … ${report.added.length - 20} more added`);
  }
  if (report.removed?.length) {
    for (const el of report.removed.slice(0, 20)) push(`- ${el.selector || el.key || 'node'}`);
    if (report.removed.length > 20) push(`  … ${report.removed.length - 20} more removed`);
  }
  if (report.layout?.length) {
    for (const l of report.layout.slice(0, 20)) push(`~ ${l.selector || l.key || 'node'}`);
    if (report.layout.length > 20) push(`  … ${report.layout.length - 20} more layout changes`);
  }
  if (report.styles?.length) {
    for (const st of report.styles.slice(0, 20)) push(`~ ${st.selector || st.key || 'node'}`);
    if (report.styles.length > 20) push(`  … ${report.styles.length - 20} more style changes`);
  }
  if (report.note) push(`Note: ${report.note}`);
  return `${lines.join('\n')}\n`;
}

export function formatQueryValue(val: unknown, indent = '  ', ancestors: unknown[] = []): string {
  if (val === null || val === undefined) return `${indent}(empty / null)`;
  if (typeof val === 'bigint') return `${indent}${val.toString()}`;
  if (typeof val !== 'object') return `${indent}${val}`;
  if (ancestors.includes(val)) return `${indent}[Circular]`;
  const nextAncestors = [...ancestors, val];
  if (Array.isArray(val)) {
    if (!val.length) return `${indent}[]`;
    return val
      .map((item, i) => {
        if (item === null || typeof item !== 'object')
          return `${indent}- ${typeof item === 'bigint' ? item.toString() : item}`;
        return `${indent}[${i}]:\n${formatQueryValue(item, indent + '  ', nextAncestors)}`;
      })
      .join('\n');
  }
  const entries = Object.entries(val as Record<string, unknown>);
  if (!entries.length) return `${indent}{}`;
  return entries
    .map(([k, v]) => {
      if (v === null || typeof v !== 'object')
        return `${indent}${k}: ${typeof v === 'bigint' ? v.toString() : v}`;
      return `${indent}${k}:\n${formatQueryValue(v, indent + '  ', nextAncestors)}`;
    })
    .join('\n');
}

export function formatQueryText(report: any): string {
  const lines: string[] = [];
  const push = (line = '') => lines.push(line);
  push(`Query: ${report.query}`);
  if (report.run?.id) push(`Run: ${report.run.id}`);
  const notice = retentionNotice(report);
  if (notice) push(notice);
  push('Result:');
  push(formatQueryValue(report.data));
  return `${lines.join('\n')}\n`;
}

function formatSecurityBanner(security: any): string | null {
  if (!security?.promptInjectionDetected) return null;
  const level = String(security.threatLevel || 'medium').toUpperCase();
  const detail =
    security.mode === 'warn'
      ? 'Malicious instructions were NOT neutralized (warn mode).'
      : 'Malicious instructions neutralized.';
  return `[SECURITY ALERT] Prompt Injection DETECTED (${level}). ${detail}`;
}

function appendAssertionsLines(lines: string[], assertions: any): void {
  if (!assertions || typeof assertions !== 'object') return;
  if (assertions.ok) {
    lines.push(`Assertions: PASS (${(assertions.passed || []).join(', ')})`);
    return;
  }
  lines.push(`Assertions: FAIL (${(assertions.failures || []).length})`);
  for (const f of assertions.failures || []) {
    lines.push(`  FAIL [${f.rule}] ${f.message}`);
  }
}

export function formatSummaryText(report: any): string {
  const lines: string[] = [];
  const push = (line = '') => lines.push(line);
  const target = report.target || {};
  const run = report.run || {};
  const vp = report.viewport || {};
  const perf = report.performance || {};
  const layout = report.layout || {};
  const notice = retentionNotice(report);

  push(`${TOOL_NAME} v${TOOL_VERSION}`);
  const securityBanner = formatSecurityBanner(report.security);
  if (securityBanner) push(securityBanner);
  push(
    `Target: ${target.finalUrl || target.requestedUrl || '(unknown)'}${
      target.httpStatus != null ? ` [HTTP ${target.httpStatus}]` : ''
    }`,
  );
  if (report.navigationDiverged || target.navigationDiverged) {
    push(
      `Navigation: DIVERGED (requested ${target.requestedUrl || '?'} -> final ${target.finalUrl || '?'})`,
    );
  }
  if (target.title) push(`Title: ${target.title}`);
  if (report.auth) {
    if (report.auth.status === 'unauthenticated') {
      push(`Auth: AUTH_REQUIRED - ${report.auth.reason || 'Authentication required'}`);
    } else if (report.auth.status === 'authenticated') {
      push('Auth: authenticated');
    }
  }
  if (report.session) {
    const s = report.session;
    const cookieCount = s.cookieCount ?? s.cookies?.count ?? s.cookies?.entries?.length ?? 0;
    push(
      `Session: mode=${s.browserMode || '?'} lifecycle=${s.lifecycle || '?'} profile=${s.profileId || '?'} lock=${s.lockState || 'none'} cookies=${cookieCount} persistence=${s.persistence?.status || '?'}`,
    );
  }
  if (run.id) push(`Run: ${run.id}${notice ? '' : ` (${run.directory || ''})`}`);
  if (run.screenshot && !notice) push(`Screenshot: ${run.screenshot}`);
  if (notice) push(notice);
  if (vp.width) push(`Viewport: ${vp.width}x${vp.height} @${vp.dpr}x${vp.mobile ? ' mobile' : ''}`);
  if (report.durationMs != null) push(`Duration: ${report.durationMs}ms`);

  const vitals = perf.webVitals || perf;
  if (vitals && typeof vitals === 'object') {
    const parts: string[] = [];
    if (vitals.lcp != null) parts.push(`LCP=${vitals.lcp}ms`);
    if (vitals.cls != null) parts.push(`CLS=${vitals.cls}`);
    if (vitals.inp != null) parts.push(`INP=${vitals.inp}ms`);
    if (vitals.fcp != null) parts.push(`FCP=${vitals.fcp}ms`);
    if (vitals.ttfb != null) parts.push(`TTFB=${vitals.ttfb}ms`);
    if (parts.length) push(`Web Vitals: ${parts.join(' ')}`);
  }

  const issueCountList = Object.entries(layout.issueCounts || {})
    .filter(([, c]) => (c as number) > 0)
    .map(([code, c]) => `${code}=${c}`)
    .join(', ');
  push(
    `Layout: overflow=${layout.horizontalOverflow ? 'YES' : 'no'} scrollTrap=${
      layout.scrollTrap ? 'YES' : 'no'
    } nodes=${layout.nodes ?? '?'}${
      typeof layout.touchTargetsBelow44 === 'number' && layout.touchTargetsBelow44 > 0
        ? ` below44=${layout.touchTargetsBelow44}`
        : ''
    }${issueCountList ? ` (${issueCountList})` : ''}`,
  );

  const sig = report.signals;
  const hasNonIssueSignals = Boolean(
    sig &&
    (sig.uncaughtErrors > 0 ||
      sig.networkFailures > 0 ||
      sig.skippedActions > 0 ||
      sig.navigationDiverged),
  );
  if (hasNonIssueSignals) {
    push(
      `Signals: issues=${sig.issues} uncaughtErrors=${sig.uncaughtErrors} networkFailures=${sig.networkFailures} skippedActions=${sig.skippedActions} navigationDiverged=${sig.navigationDiverged ? 'yes' : 'no'}`,
    );
  }

  if (report.issues?.length) {
    push('Issues:');
    for (const issue of report.issues) {
      push(`  [${issue.severity || 'info'}] ${issue.code}: ${issue.message}`);
    }
  } else if (hasNonIssueSignals) {
    push(
      'Issues: no layout/a11y issues (non-zero runtime signals detected; see Errors/Network/Interactions/Navigation)',
    );
  } else {
    push('Issues: none detected');
  }

  if (report.errors) {
    push(
      `Errors: uncaught=${report.errors.uncaughtCount ?? 0} logErrors=${report.errors.logErrorCount ?? 0}`,
    );
    for (const err of report.errors.uncaught || []) {
      push(`  uncaught: ${err.text || err.message || safeJsonStringify(err)}`);
    }
  }

  if (report.console) {
    const counts = Object.entries(report.console.counts || {})
      .filter(([, c]) => (c as number) > 0)
      .map(([k, c]) => `${k}=${c}`)
      .join(' ');
    if (counts) push(`Console counts: ${counts}`);
  }

  if (report.network) {
    push(`Network: total=${report.network.total ?? 0} failed=${report.network.failed ?? 0}`);
  }

  if (report.landmarks) {
    const counts = Object.entries(report.landmarks)
      .filter(([, v]) => (v as any)?.count)
      .map(([k, v]) => `${k}=${(v as any).count}`)
      .join(' ');
    if (counts) push(`Landmarks: ${counts}`);
  }

  if (report.headings?.outline?.length || report.headings?.items?.length) {
    push('Headings:');
    const outline =
      report.headings.outline ||
      report.headings.items.map((h: any) => `h${h.level}: ${h.text || '(empty)'}`);
    for (const h of outline.slice(0, 30)) {
      push(`  ${h}`);
    }
  }

  if (report.interactive?.items?.length) {
    const inter = report.interactive;
    push('Interactive Elements (@eN):');
    push('  Ref    Tag/Role     Name');
    push('  -----  -----------  --------------------------------');
    for (const item of inter.items) {
      const ref = (item.ref || '').padEnd(6);
      const tagRole = (item.role ? `${item.tag}/${item.role}` : item.tag).padEnd(14);
      const name = (item.name || item.accessibleName || '').slice(0, 40);
      push(`  ${ref} ${tagRole} ${name}`);
    }
    if (inter.total > inter.showing) {
      push(
        notice
          ? `  Re-run with '--focus interactive' to view all ${inter.total} elements.`
          : `  Use '--focus interactive' or 'show ${run.id || '<id>'} interactive.items' to view all ${inter.total} elements.`,
      );
    }
  }

  if (report.interactions) {
    const inter = report.interactions;
    push(`Interactions: performed=${inter.performed ?? 0} explored=${inter.explored ?? 0}`);
    if (Array.isArray(inter.skippedActions) && inter.skippedActions.length) {
      push('  Skipped Actions:');
      for (const sa of inter.skippedActions) {
        push(`    - ${sa.type} ${sa.target}: ${sa.status} (${sa.reason})`);
      }
    }
    if (inter.diff) {
      const d = inter.diff;
      push(
        `  Diff: +${d.added ?? 0} added, -${d.removed ?? 0} removed, ${d.layoutChanged ?? 0} layout changed, ${
          d.stateChanged ?? 0
        } state changed`,
      );
    }
  }

  if (report.matrix) {
    push(`Matrix: ${report.matrix.viewports?.length ?? 0} viewports analyzed`);
    for (const v of report.matrix.viewports || []) {
      const vp = v?.viewport || {};
      push(
        `  viewport=${vp.width ?? '?'}x${vp.height ?? '?'} overflow=${v?.overflow ? 'YES' : 'no'} issues=${v?.issues ?? 0}`,
      );
    }
  }

  appendAssertionsLines(lines, report.assertions);

  if (report.warnings?.length) {
    push('Warnings:');
    for (const w of report.warnings) push(`  - ${w}`);
    if (
      (typeof report.warningsCount === 'number' && report.warningsCount > report.warnings.length) ||
      report.truncated?.warnings
    ) {
      const extra =
        typeof report.warningsCount === 'number' && report.warningsCount > report.warnings.length
          ? ` (+${report.warningsCount - report.warnings.length} more)`
          : ' (truncated)';
      push(
        notice
          ? `  ...${extra}; re-run or check console/issues for full warnings`
          : `  ...${extra}; run show ${run.id || '<id>'} warnings`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatFocusSliceText(report: any, options: any = {}): string {
  const lines: string[] = [];
  const push = (line = '') => lines.push(line);
  const target = report.target || {};
  const run = report.run || {};
  const notice = retentionNotice(report);
  push(`${TOOL_NAME} v${TOOL_VERSION} (Focus View)`);
  const securityBanner = formatSecurityBanner(report.security);
  if (securityBanner) push(securityBanner);
  push(`Target: ${target.finalUrl || target.requestedUrl || '(unknown)'}`);
  if (report.navigationDiverged || target.navigationDiverged) {
    push(
      `Navigation: DIVERGED (requested ${target.requestedUrl || '?'} -> final ${target.finalUrl || '?'})`,
    );
  }
  if (report.auth?.status === 'unauthenticated') {
    push(`Auth: AUTH_REQUIRED - ${report.auth.reason || 'Authentication required'}`);
  }
  if (run.id) push(`Run: ${run.id}`);
  if (notice) push(notice);

  if (report.issues !== undefined) {
    const sig = report.signals;
    const hasNonIssueSignals = Boolean(
      sig &&
      (sig.uncaughtErrors > 0 ||
        sig.networkFailures > 0 ||
        sig.skippedActions > 0 ||
        sig.navigationDiverged),
    );
    if (hasNonIssueSignals) {
      push(
        `Signals: issues=${sig.issues} uncaughtErrors=${sig.uncaughtErrors} networkFailures=${sig.networkFailures} skippedActions=${sig.skippedActions} navigationDiverged=${sig.navigationDiverged ? 'yes' : 'no'}`,
      );
    }
    push('Issues:');
    for (const issue of report.issues || []) {
      push(`  [${issue.severity || 'info'}] ${issue.code}: ${issue.message}`);
    }
    if (!(report.issues || []).length) {
      push(
        hasNonIssueSignals
          ? '  (no layout/a11y issues; non-zero runtime signals detected)'
          : '  (none)',
      );
    }
    if (report.shifts != null) push(`Cumulative Layout Shift (CLS): ${report.shifts}`);
    if (report.layout) {
      push(
        `Layout: overflow=${report.layout.horizontalOverflow ? 'yes' : 'no'} scrollWidth=${
          report.layout.documentScrollWidth ?? '?'
        }${
          typeof report.layout.touchTargetsBelow44 === 'number' &&
          report.layout.touchTargetsBelow44 > 0
            ? ` touchTargetsBelow44=${report.layout.touchTargetsBelow44}`
            : ''
        }`,
      );
      if (
        Array.isArray(report.layout.touchTargetsBelow44Items) &&
        report.layout.touchTargetsBelow44Items.length > 0
      ) {
        push(
          `Touch targets below 44px (${report.layout.touchTargetsBelow44 ?? report.layout.touchTargetsBelow44Items.length}):`,
        );
        for (const item of report.layout.touchTargetsBelow44Items.slice(0, 10)) {
          push(
            `  - ${item.ref || item.selector || 'el'} (${item.width ?? '?'}x${item.height ?? '?'}) "${item.label || ''}" ${item.cssPath || ''}`,
          );
        }
      }
    }
    if (report.scrollLock)
      push(
        `ScrollLock: trapRisk=${report.scrollLock.trapRisk ? 'yes' : 'no'}${
          report.scrollLock.intentionalModalLock ? ' (intentionalModalLock=yes)' : ''
        }`,
      );
    if (report.errors?.uncaught?.length || report.errors?.logErrors?.length) {
      const u = report.errors?.uncaught || [];
      const l = report.errors?.logErrors || [];
      push(`Errors: uncaught=${u.length} logErrors=${l.length}`);
      for (const err of u.slice(0, 5)) {
        push(`  uncaught: ${err.text || err.message || safeJsonStringify(err)}`);
      }
    }
    if (report.networkFailures?.failed > 0) {
      push(
        `Network Failures: ${report.networkFailures.failed} failed (of ${report.networkFailures.total ?? 0})`,
      );
      for (const f of (report.networkFailures.failures || []).slice(0, 10)) {
        push(
          `  failed: ${f.method || '?'} ${f.url}${f.status != null ? ` [${f.status}]` : ''} ${f.errorText || ''}`,
        );
        if (f.responseBody) {
          push(`    body: ${shortText(f.responseBody, 200)}`);
        }
      }
    }
    if (Array.isArray(report.skippedActions) && report.skippedActions.length) {
      push(`Skipped Actions (${report.skippedActions.length}):`);
      for (const sa of report.skippedActions) {
        push(`  - ${sa.type} ${sa.target}: ${sa.status} (${sa.reason})`);
      }
    }
    if (report.console?.entries?.length) {
      push('Console Errors:');
      for (const entry of report.console.entries)
        push(`  ${entry.type}: ${safeJsonStringify(entry.args)}`);
    }
  }
  if (report.forms !== undefined) {
    const forms = report.forms || {};
    push(`Forms: count=${forms.items?.length ?? forms.count ?? 0}`);
    if (forms.items?.length) {
      for (const item of forms.items) {
        const nameStr = item.name ? ` name="${item.name}"` : '';
        const idStr = item.id ? ` id="${item.id}"` : '';
        const labelStr = item.label ? ` label="${item.label}"` : '';
        const typeStr = item.type
          ? ` type="${item.type}"`
          : item.tag === 'input'
            ? ' type="text"'
            : '';
        push(
          `  Control: [${item.tag || 'input'}]${typeStr}${nameStr}${idStr}${labelStr} required=${item.required ? 'yes' : 'no'}`,
        );
      }
    }
    if (forms.controls?.length) {
      push(`Controls (${forms.controls.length}):`);
      for (const ctrl of forms.controls.slice(0, 15)) {
        push(`  [${ctrl.tag || 'input'}] name="${ctrl.name || ''}" type="${ctrl.type || ''}"`);
      }
    }
  }
  if (report.dom !== undefined) {
    const dom = report.dom || {};
    const stats = dom.stats || {};
    push(
      `DOM Stats: ${stats.elementNodes ?? 0} elements, maxDepth ${stats.maxDepthReached ?? 0}, shadowRoots ${
        stats.shadowRoots ?? 0
      }, iframes ${stats.iframes ?? 0}`,
    );
    const domTrees = dom.trees ?? dom.tree;
    if (domTrees) {
      push('DOM Outline:');
      const walk = (node: any, depth = 0) => {
        if (!node || depth > 4) return;
        const tag = node.node || node.tag || node.type || 'node';
        const id = !node.node && node.id ? `#${node.id}` : '';
        push(`${'  '.repeat(depth)}${tag}${id}`);
        for (const child of (node.children || []).slice(0, 8)) walk(child, depth + 1);
      };
      if (Array.isArray(domTrees)) domTrees.forEach((t: any) => walk(t, 1));
      else walk(domTrees, 1);
    }
  }
  if (report.network !== undefined) {
    const net = report.network || {};
    const s = net.summary || {};
    push(`Network: total=${s.total ?? 0} failed=${s.failed ?? 0}`);
    if (net.filter) {
      push(`  Filter: "${net.filter}" (matched=${net.matched ?? 0}/${net.total ?? s.total ?? 0})`);
    }
    if (net.filter && Array.isArray(net.requests) && net.requests.length) {
      push('Requests:');
      for (const req of net.requests.slice(0, 30)) {
        const statusPart = req.status != null ? ` [${req.status}]` : '';
        push(`  ${req.method || '?'}${statusPart} ${req.url || ''}`);
      }
    } else if (net.filter) {
      push('  (no matching network requests)');
    }
    if (net.failures?.length) {
      push('Failures:');
      for (const f of net.failures) {
        push(
          `  failed: ${f.method || '?'} ${f.url}${f.status != null ? ` [${f.status}]` : ''} ${f.errorText || ''}`,
        );
        if (f.responseBody) {
          push(`    body: ${shortText(f.responseBody, 200)}`);
        }
      }
    }
  }
  if (report.performance !== undefined) {
    const perf = report.performance || {};
    const vitals = perf.page?.webVitals || perf.vitals || {};
    push('Performance & Web Vitals:');
    if (vitals.lcp != null) push(`  LCP: ${vitals.lcp}ms`);
    if (vitals.cls != null) push(`  CLS: ${vitals.cls}`);
    if (vitals.inp != null) push(`  INP: ${vitals.inp}ms`);
    if (vitals.fcp != null) push(`  FCP: ${vitals.fcp}ms`);
    if (vitals.ttfb != null) push(`  TTFB: ${vitals.ttfb}ms`);
    if (perf.page?.navigation?.duration != null)
      push(`  Navigation duration: ${perf.page.navigation.duration}ms`);
  }
  if (report.console !== undefined && report.issues === undefined) {
    const c = report.console || {};
    push(
      `Console entries: ${c.matched ?? c.entries?.length ?? 0} (total: ${c.total ?? c.entries?.length ?? 0})`,
    );
    if (c.level) push(`  Level: ${Array.isArray(c.level) ? c.level.join(',') : c.level}`);
    if (c.filter) push(`  Filter: "${c.filter}"`);
    const counts = Object.entries(c.counts || {})
      .filter(([, v]) => (v as number) > 0)
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    if (counts) push(`  Counts: ${counts}`);
    if (c.entries?.length) {
      push('Entries:');
      for (const entry of c.entries.slice(0, 50)) {
        const argsStr = (entry.args || [])
          .map((a: any) => (typeof a === 'string' ? a : safeJsonStringify(a)))
          .join(' ');
        push(`  [${entry.type || 'log'}] ${argsStr || entry.text || ''}`);
      }
    } else {
      push('  (no matching console entries)');
    }
  }
  if (report.interactive !== undefined) {
    const inter = report.interactive || {};
    const items = inter.items || [];
    if (options?.compact) {
      if (typeof inter.tree === 'string') {
        push(inter.tree);
      } else {
        push(
          formatInteractiveTreeText(items, {
            compact: true,
            depth: options?.depth ?? undefined,
            urls: options?.urls ?? false,
          }),
        );
      }
    } else {
      push(`Interactive Elements: count=${inter.count ?? items.length}`);
      push('  Ref    Tag/Role     Name');
      push('  -----  -----------  --------------------------------');
      for (const item of items) {
        const ref = (item.ref || '').padEnd(6);
        const tagRole = (item.role ? `${item.tag}/${item.role}` : item.tag).padEnd(14);
        const name = (item.name || item.accessibleName || '').slice(0, 40);
        push(`  ${ref} ${tagRole} ${name}`);
      }
    }
  }
  if (report.storage !== undefined) {
    const storage = report.storage || {};
    const local = storage.localStorage || {};
    const session = storage.sessionStorage || {};
    push(
      `Storage: localStorage=${local.count ?? local.entries?.length ?? 0} sessionStorage=${session.count ?? session.entries?.length ?? 0}`,
    );
    if (local.entries?.length) {
      push('  localStorage entries:');
      for (const entry of local.entries.slice(0, 20)) {
        push(`    ${entry.key}: ${entry.value ?? ''}`);
      }
    }
    if (session.entries?.length) {
      push('  sessionStorage entries:');
      for (const entry of session.entries.slice(0, 20)) {
        push(`    ${entry.key}: ${entry.value ?? ''}`);
      }
    }
  }
  if (report.session !== undefined) {
    const s = report.session || {};
    const cookieEntries = Array.isArray(s.cookies) ? s.cookies : (s.cookies?.entries ?? []);
    const cookieCount = s.cookieCount ?? s.cookies?.count ?? cookieEntries.length;
    push(
      `Session: mode=${s.browserMode || '?'} lifecycle=${s.lifecycle || '?'} profile=${s.profileId || '?'} lock=${s.lockState || 'none'} devToolsEndpoint=${s.devToolsEndpointPresent ? 'yes' : 'no'}`,
    );
    if (s.profileDirectory) push(`  profileDirectory: ${s.profileDirectory}`);
    if (s.persistence) {
      push(
        `  persistence: ${s.persistence.status} (cookieStoreOnDisk=${s.persistence.cookieStoreOnDisk ? 'yes' : 'no'}) — ${s.persistence.note}`,
      );
    }
    push(`  cookies (${s.targetOrigin || 'target'}): ${cookieCount}`);
    for (const c of cookieEntries.slice(0, 20)) {
      push(
        `    ${c.name} domain=${c.domain} path=${c.path} session=${Boolean(c.session)} httpOnly=${Boolean(c.httpOnly)} secure=${Boolean(c.secure)} sameSite=${c.sameSite ?? 'none'}`,
      );
    }
  }
  appendAssertionsLines(lines, report.assertions);
  return `${lines.join('\n')}\n`;
}

export function formatInteractiveDeltaText(delta: any): string {
  if (!delta || typeof delta !== 'object') return '';
  const lines: string[] = [];
  lines.push(`Interactive Delta: ${delta.kind} (${delta.changed ? 'changed' : 'no changes'})`);
  if (delta.runId) lines.push(`  Run ID: ${delta.runId}`);
  lines.push(`  Additions: ${delta.additions ?? 0}`);
  lines.push(`  Removals: ${delta.removals ?? 0}`);
  if (delta.replacements !== undefined) lines.push(`  Replacements: ${delta.replacements}`);
  lines.push(`  Unchanged: ${delta.unchanged ?? 0}`);
  if (delta.scrollChanged) {
    lines.push(
      delta.kind === 'unchanged'
        ? '  Scroll: changed (interactive elements unchanged)'
        : '  Scroll: changed',
    );
  }
  if (delta.changes?.length) {
    lines.push('  Changes:');
    for (const c of delta.changes.slice(0, 20)) {
      lines.push(`    ${c.op} ${c.ref} [${c.role || c.tag || ''}] "${c.name || ''}"`);
    }
    if (delta.changes.length > 20) {
      lines.push(`    ... (${delta.changes.length - 20} more changes)`);
    }
  }
  if (Array.isArray(delta.actions) && delta.actions.length) {
    lines.push('Actions:');
    for (const action of delta.actions) {
      const type = action?.type ?? 'action';
      const target = action?.target ? ` ${action.target}` : '';
      const status = action?.status ?? 'unknown';
      const reason = action?.reason ? ` (${action.reason})` : '';
      lines.push(`  - ${type}${target}: ${status}${reason}`);
    }
  }
  if (delta.diff) {
    lines.push('\nUnified Diff:');
    lines.push(delta.diff);
  }
  appendAssertionsLines(lines, delta.assertions);
  return `${lines.join('\n')}\n`;
}

export function formatText(report: any, options: any = {}): string {
  if (!report || typeof report !== 'object') return `${String(report)}\n`;
  if (report.ok === false && report.error) {
    return `${TOOL_NAME} v${TOOL_VERSION} ERROR: [${report.error.code || 'ERROR'}] ${report.error.message || ''}\n`;
  }
  if (report.kind === 'delta' || report.kind === 'unchanged') {
    return formatInteractiveDeltaText(report);
  }
  if (report.before && report.after && report.summary) return formatDiffText(report);
  if (report.query && 'data' in report) return formatQueryText(report);
  if (report.layout?.issueCounts !== undefined) return formatSummaryText(report);
  if (
    (report.issues !== undefined && report.shifts !== undefined && !report.page) ||
    (report.forms !== undefined && !report.page) ||
    (report.dom !== undefined && !report.page && !report.layout) ||
    (report.network !== undefined && !report.page && !report.layout) ||
    (report.performance !== undefined && !report.page && !report.layout) ||
    (report.interactive !== undefined && !report.page && !report.layout) ||
    (report.storage !== undefined && !report.page && !report.layout) ||
    (report.session !== undefined && !report.page && !report.layout) ||
    (report.console !== undefined && report.issues === undefined && !report.page && !report.layout)
  ) {
    return formatFocusSliceText(report, options);
  }

  const lines: string[] = [];
  const push = (line = '') => lines.push(line);
  const target = report.target || {};
  const page = report.page || {};
  const metrics = page.metrics || {};
  const dom = report.dom || {};
  const stats = dom.stats || {};
  const env = report.environment || {};

  push(`${TOOL_NAME} v${TOOL_VERSION}`);
  push(`Target: ${target.finalUrl || target.requestedUrl || options?.url || '(unknown)'}`);
  if (report.navigationDiverged || target.navigationDiverged) {
    push(
      `Navigation: DIVERGED (requested ${target.requestedUrl || '?'} -> final ${target.finalUrl || '?'})`,
    );
  }
  if (target.httpStatus != null) push(`HTTP status: ${target.httpStatus}`);
  push(`Title: ${target.title ?? page.title ?? '(none)'}`);
  if (report.auth) {
    if (report.auth.status === 'unauthenticated') {
      push(`Auth: AUTH_REQUIRED - ${report.auth.reason || 'Authentication required'}`);
    } else if (report.auth.status === 'authenticated') {
      push('Auth: authenticated');
    }
  }
  if (report.session) {
    const s = report.session;
    const cookieCount = s.cookieCount ?? s.cookies?.count ?? s.cookies?.entries?.length ?? 0;
    push(
      `Session: mode=${s.browserMode || '?'} lifecycle=${s.lifecycle || '?'} profile=${s.profileId || '?'} lock=${s.lockState || 'none'} cookies=${cookieCount} persistence=${s.persistence?.status || '?'}`,
    );
  }
  const notice = retentionNotice(report);
  if (notice) push(notice);
  if (env.browser) push(`Browser: ${env.browser}`);
  if (env.viewport) {
    push(
      `Viewport: ${env.viewport.width}x${env.viewport.height} @${env.viewport.dpr}x` +
        `${env.viewport.mobile ? ' mobile' : ''}${env.touch ? ' touch' : ''}`,
    );
  }
  push(
    `Page: readyState=${page.readyState ?? '?'} scroll=(${metrics.scrollX ?? '?'},${metrics.scrollY ?? '?'}) ` +
      `scrollSize=${metrics.documentScrollWidth ?? '?'}x${metrics.documentScrollHeight ?? '?'} ` +
      `horizontalOverflow=${metrics.horizontalOverflow ? 'yes' : 'no'}`,
  );
  if (metrics.visualViewport) {
    const vv = metrics.visualViewport;
    push(
      `Visual viewport: ${Math.round(vv.width)}x${Math.round(vv.height)} ` +
        `offset=(${Math.round(vv.offsetLeft)},${Math.round(vv.offsetTop)}) scale=${vv.scale}`,
    );
  }
  if (page.media) {
    push(
      `Media: dark=${page.media.prefersColorSchemeDark ? 'yes' : 'no'} ` +
        `reducedMotion=${page.media.prefersReducedMotion ? 'yes' : 'no'} ` +
        `portrait=${page.media.portrait ? 'yes' : 'no'}`,
    );
  }
  const domTrees = dom.trees ?? dom.tree;
  if (domTrees || dom.stats) {
    push(
      `DOM: ${stats.elementNodes ?? 0} elements (visible ${stats.visibleElements ?? 0}, ` +
        `hidden ${stats.hiddenElements ?? 0}), depth ${stats.maxDepthReached ?? 0}, ` +
        `shadowRoots ${stats.shadowRoots ?? 0}, iframes ${stats.iframes ?? 0}` +
        `${stats.truncated || dom.truncated ? ', TRUNCATED' : ''}`,
    );
  }
  if (report.landmarks) {
    const counts = Object.entries(report.landmarks)
      .filter(([, value]: any) => value && value.count)
      .map(([name, value]: any) => `${name}=${value.count}`);
    if (counts.length) push(`Landmarks: ${counts.join(' ')}`);
  }
  if (report.headings?.items?.length) {
    push('Headings:');
    for (const heading of report.headings.items.slice(0, 30)) {
      push(
        `  h${heading.level} ${heading.text || '(empty)'}${heading.id ? ` #${heading.id}` : ''}`,
      );
    }
    if (report.headings.truncated) push('  … truncated');
  }
  if (report.issues?.length) {
    push('Issues:');
    for (const issue of report.issues.slice(0, 40)) {
      push(`  [${issue.severity || 'info'}] ${issue.code}: ${issue.message}`);
    }
    if (report.issues.length > 40) push(`  … ${report.issues.length - 40} more`);
  }
  if (report.console) {
    const counts = report.console.counts || {};
    const summary = Object.entries(counts)
      .filter(([, count]) => count)
      .map(([type, count]) => `${type}=${count}`)
      .join(' ');
    if (summary) push(`Console: ${summary}`);
    for (const entry of (report.console.entries || []).slice(0, 15)) {
      if (entry.type === 'error' || entry.type === 'warning' || entry.type === 'warn') {
        push(`  ${entry.type}: ${safeJsonStringify(entry.args)}`);
      }
    }
  }
  if (report.errors?.uncaught?.length) {
    push(`Uncaught exceptions: ${report.errors.uncaught.length}`);
    for (const error of report.errors.uncaught.slice(0, 10)) {
      push(`  ${error.text || error.message || '(unknown)'}`);
    }
  }
  if (report.network) {
    const summary = report.network.summary || {};
    push(
      `Network: ${summary.total ?? 0} requests, ${summary.failed ?? 0} failed, ` +
        `${summary.statusClasses ? JSON.stringify(summary.statusClasses) : ''}`,
    );
    for (const request of (report.network.failures || []).slice(0, 10)) {
      push(`  failed: ${request.method || '?'} ${request.url} ${request.errorText || ''}`);
    }
  }
  if (report.storage) {
    const local = report.storage.localStorage || {};
    const session = report.storage.sessionStorage || {};
    push(
      `Storage: localStorage ${local.count ?? 0} keys, sessionStorage ${session.count ?? 0} keys`,
    );
  }
  if (report.cookies) {
    push(`Cookies: ${report.cookies.count ?? 0}`);
  }
  if (report.screenshots?.length) {
    for (const shot of report.screenshots) {
      const role = shot.role ? `[${shot.role}] ` : '';
      push(
        `Screenshot: ${role}${shot.path} (${shot.bytes} bytes${shot.width ? `, ${shot.width}x${shot.height}` : ''})`,
      );
    }
  }

  const treeRoots = dom.trees ?? dom.tree;
  const rootList = Array.isArray(treeRoots) ? treeRoots : treeRoots ? [treeRoots] : [];
  if (rootList.length) {
    push('DOM outline:');
    let emitted = 0;
    const maxOutline = 300;
    const walkText = (node: any, depth: number) => {
      if (!node || emitted >= maxOutline) return;
      if (node.type === 'text') {
        push(`${'  '.repeat(depth)}"${node.text}"`);
        emitted += 1;
        return;
      }
      const flags = [
        node.rendered === false ? 'hidden' : null,
        node.inViewport ? 'inViewport' : null,
        node.interactive ? 'interactive' : null,
        node.scroll ? 'scrollable' : null,
      ].filter(Boolean);
      const rect = node.rect?.viewport;
      const size = rect ? ` ${Math.round(rect.width)}x${Math.round(rect.height)}` : '';
      push(
        `${'  '.repeat(depth)}${node.selector || node.tag}${size}` +
          `${flags.length ? ` [${flags.join(',')}]` : ''}` +
          `${node.ownText ? ` “${node.ownText}”` : ''}`,
      );
      emitted += 1;
      for (const child of node.children || []) walkText(child, depth + 1);
      if (node.shadowRoot) {
        push(`${'  '.repeat(depth + 1)}#shadow-root`);
        for (const child of node.shadowRoot.children || []) walkText(child, depth + 2);
      }
      if (node.frameContent) {
        push(`${'  '.repeat(depth + 1)}#iframe-content`);
        walkText(node.frameContent, depth + 2);
      }
    };
    for (const root of rootList) walkText(root, 0);
    if (emitted >= maxOutline) push('  … outline truncated');
  }

  if (report.warnings?.length) {
    push('Warnings:');
    for (const warning of report.warnings.slice(0, 30)) push(`  - ${warning}`);
  }
  if (report.meta?.truncation) {
    push(`Truncation: ${JSON.stringify(report.meta.truncation)}`);
  }
  appendAssertionsLines(lines, report.assertions);
  return `${lines.join('\n')}\n`;
}

export function truncateOutput(content: string, maxOutput?: number): string {
  if (!maxOutput || maxOutput <= 0 || content.length <= maxOutput) {
    return content;
  }

  const sliced = content.slice(0, maxOutput);
  const totalChars = content.length;

  return `${sliced}\n[truncated: showing ${maxOutput} of ${totalChars} chars. Use --max-output or --focus <slice> to narrow] (or --no-max-output to disable output cap)\n`;
}

export function formatActionTarget(act: any): string {
  if (!act) return '@ref';
  const target = act.target;
  const targetStr = typeof target === 'string' ? target : '';
  if (act.type === 'key') return `key "${act.value || targetStr || 'unknown'}"`;
  if (act.type === 'scroll') return `scroll ${act.value || targetStr || 'view'}`;
  if (target && typeof target === 'object') {
    const name = target.name || target.accessibleName || '';
    const tag = target.tag || '';
    if (name) return `"${name}" (${tag || act.value || '@ref'})`;
    if (tag) return `${tag} (${act.value || '@ref'})`;
  }
  return act.value || targetStr || act.selector || '@ref';
}

export function serializeOutput(report: any, options: any = {}): string {
  const opts = options || {};
  let output: string;

  if (opts.format === 'text') {
    output = formatText(report, opts);
    const isInteractionsExcluded =
      Array.isArray(opts.exclude) && opts.exclude.includes('interactions');
    const include = opts.include ?? opts.only;
    const isInteractionsIncluded =
      !include ||
      (Array.isArray(include)
        ? include.includes('interactions')
        : typeof include === 'string'
          ? include
              .split(',')
              .map((s: string) => s.trim())
              .includes('interactions')
          : include instanceof Set
            ? include.has('interactions')
            : true);
    const isLiveExploreOnly = Boolean(opts.explore && (!opts.actions || opts.actions.length === 0));
    const rawActions =
      isInteractionsExcluded || !isInteractionsIncluded || isLiveExploreOnly
        ? undefined
        : opts.interactionActions || report?.interactions?.actions;
    if (
      Array.isArray(rawActions) &&
      rawActions.length > 0 &&
      !opts.full &&
      !opts.focus &&
      !opts.delta
    ) {
      const actionLines: string[] = [];
      for (const act of rawActions) {
        if (!act) continue;
        if (act.status === 'executed' || act.status === 'performed') {
          const effectNote = act.note
            ? ` (${act.note})`
            : act.effect
              ? ` [effect=${act.effect}, ${act.settledAfterMs ?? 0}ms]`
              : '';
          actionLines.push(`✓ Executed ${act.type} on ${formatActionTarget(act)}${effectNote}`);
        } else if (act.status === 'skipped') {
          actionLines.push(
            `⚠ Skipped ${act.type} on ${formatActionTarget(act)}: ${act.reason || 'safety gate'}`,
          );
        } else if (act.status === 'failed') {
          actionLines.push(
            `✗ Failed ${act.type} on ${formatActionTarget(act)}: ${act.reason || act.error || 'action failed'}`,
          );
        }
      }
      if (actionLines.length > 0) {
        output = `${actionLines.join('\n')}\n${output}`;
      }
    }
    if (opts.maxOutput && opts.maxOutput > 0) {
      output = truncateOutput(output, opts.maxOutput);
    }
  } else {
    const fullJson = `${safeJsonStringify(report, opts.pretty ? 2 : 0)}\n`;
    if (opts.maxOutput && opts.maxOutput > 0 && fullJson.length > opts.maxOutput) {
      const isUnsaved = Boolean(opts.private || opts.ephemeral || retentionNotice(report));
      const hint = isUnsaved
        ? 'Output exceeded --max-output (private/ephemeral run is not saved; show/diff unavailable). Re-run with --compact, --focus <slice>, or --no-max-output.'
        : 'Output exceeded --max-output. Use --compact, narrow dotted paths via `show <run-id> <path>`, or --no-max-output.';
      const envelope: Record<string, unknown> = {
        ok: typeof report?.ok === 'boolean' ? report.ok : true,
        truncated: true,
        maxOutput: opts.maxOutput,
        totalChars: fullJson.length,
        ...(report?.run?.id ? { runId: report.run.id } : {}),
        ...(report?.query ? { query: report.query } : {}),
        ...(report?.assertions ? { assertions: report.assertions } : {}),
        hint,
        preview: '',
      };
      const baseStr = `${safeJsonStringify(envelope, opts.pretty ? 2 : 0)}\n`;
      if (opts.maxOutput < baseStr.length) {
        delete envelope.preview;
        output = `${safeJsonStringify(envelope, opts.pretty ? 2 : 0)}\n`;
      } else {
        // Binary search largest prefix of fullJson that keeps serialized envelope <= opts.maxOutput
        let low = 0;
        let high = Math.min(fullJson.length, opts.maxOutput);
        let best = 0;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          envelope.preview = fullJson.slice(0, mid);
          const candidate = `${safeJsonStringify(envelope, opts.pretty ? 2 : 0)}\n`;
          if (candidate.length <= opts.maxOutput) {
            best = mid;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        envelope.preview = fullJson.slice(0, best);
        output = `${safeJsonStringify(envelope, opts.pretty ? 2 : 0)}\n`;
      }
    } else {
      output = fullJson;
    }
  }

  if (opts.contentBoundaries) {
    const origin =
      report?.target?.finalUrl ||
      report?.target?.requestedUrl ||
      report?.after?.target?.finalUrl ||
      report?.before?.target?.finalUrl ||
      'unknown';
    output = wrapContentBoundaries(output, origin);
  }

  return output;
}

export interface FormatTreeOptions {
  compact?: boolean;
  urls?: boolean;
  depth?: number;
}

export function formatInteractiveTreeText(items: any[], options: FormatTreeOptions = {}): string {
  if (!Array.isArray(items) || items.length === 0) {
    return '(no interactive elements)\n';
  }

  const cleanField = (value: unknown): string =>
    String(normalizeControlTokens(String(value ?? '')))
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

  const buildLine = (item: any, depth: number): string => {
    const indent = '  '.repeat(depth);
    const role = cleanField(item.role || item.tag || 'element') || 'element';
    const ref = item.ref ? `${item.ref} ` : '';

    const name = cleanField(item.accessibleName || item.name || '');
    const nameStr = name ? ` "${name.replace(/"/g, '\\"')}"` : '';

    const attrs: string[] = [];
    if (item.type && item.tag === 'input') {
      const cleanType = cleanField(item.type);
      if (cleanType) attrs.push(`type="${cleanType.replace(/"/g, '\\"')}"`);
    }
    if (item.placeholder) {
      const cleanPlaceholder = cleanField(item.placeholder);
      if (cleanPlaceholder) attrs.push(`placeholder="${cleanPlaceholder.replace(/"/g, '\\"')}"`);
    }
    if (item.level) attrs.push(`level=${item.level}`);
    if (item.checked !== undefined && item.checked !== null && item.checked !== false) {
      attrs.push(item.checked === 'mixed' ? 'checked="mixed"' : 'checked');
    }
    if (item.expanded !== undefined && item.expanded !== null) {
      attrs.push(`expanded=${item.expanded}`);
    }
    if (item.selected) attrs.push('selected');
    if (item.disabled) attrs.push('disabled');
    if (item.required) attrs.push('required');
    const itemUrl = item.url ?? item.href;
    if (options.urls && itemUrl) {
      const cleanUrl = cleanField(itemUrl);
      if (cleanUrl) attrs.push(`url="${cleanUrl.replace(/"/g, '\\"')}"`);
    }
    if (item.ref) attrs.push(`ref=${item.ref}`);

    const attrStr = attrs.length > 0 ? ` [${attrs.join(', ')}]` : '';
    return `${indent}${ref}[${role}]${nameStr}${attrStr}`;
  };

  if (!options.compact) {
    const lines: string[] = [];
    let omittedCount = 0;
    for (const item of items) {
      const depth = Math.max(0, item.depth ?? item.indent ?? 0);
      if (options.depth !== undefined && depth > options.depth) {
        omittedCount += 1;
        continue;
      }
      lines.push(buildLine(item, depth));
    }
    if (lines.length === 0) {
      return omittedCount > 0
        ? `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)\n`
        : '(no interactive elements)\n';
    }
    if (omittedCount > 0) {
      lines.push(
        `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  const hasInteractiveDepth = items.some((i) => typeof i?.interactiveDepth === 'number');
  if (hasInteractiveDepth) {
    const lines: string[] = [];
    let omittedCount = 0;
    for (const item of items) {
      const depth = Math.max(0, item.interactiveDepth ?? 0);
      if (options.depth !== undefined && depth > options.depth) {
        omittedCount += 1;
        continue;
      }
      lines.push(buildLine(item, depth));
    }
    if (lines.length === 0) {
      return omittedCount > 0
        ? `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)\n`
        : '(no interactive elements)\n';
    }
    if (omittedCount > 0) {
      lines.push(
        `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  const allLines = items.map((item) => {
    const depth = Math.max(0, item.depth ?? item.indent ?? 0);
    return buildLine(item, depth);
  });
  const compacted = compactInteractiveTree(allLines.join('\n'));
  if (compacted === '(no interactive elements)\n') {
    return compacted;
  }

  const keptLines = compacted.split('\n').filter((l) => l.length > 0);
  const indentStack: number[] = [];
  let finalLines: string[] = [];
  let omittedCount = 0;

  for (const line of keptLines) {
    const trimmed = line.trimStart();
    const origIndent = Math.floor((line.length - trimmed.length) / 2);
    while (indentStack.length > 0 && indentStack[indentStack.length - 1] >= origIndent) {
      indentStack.pop();
    }
    indentStack.push(origIndent);
    const compactDepth = indentStack.length - 1;
    if (options.depth !== undefined && compactDepth > options.depth) {
      omittedCount += 1;
      continue;
    }
    finalLines.push(`${'  '.repeat(compactDepth)}${trimmed}`);
  }

  if (options.depth !== undefined && omittedCount > 0 && finalLines.length > 0) {
    const prunedAfterDepth = compactInteractiveTree(finalLines.join('\n'));
    finalLines =
      prunedAfterDepth === '(no interactive elements)\n'
        ? []
        : prunedAfterDepth.split('\n').filter((l) => l.length > 0);
  }

  if (finalLines.length === 0) {
    return omittedCount > 0
      ? `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)\n`
      : '(no interactive elements)\n';
  }
  if (omittedCount > 0) {
    finalLines.push(
      `... ${omittedCount} deeper interactive item(s) omitted by --depth (omit --depth to expand)`,
    );
  }
  return `${finalLines.join('\n')}\n`;
}

export function compactInteractiveTree(tree: string): string {
  const lines = tree.split('\n').filter((l) => l.length > 0);
  if (lines.length === 0) return '(no interactive elements)\n';

  const countIndent = (line: string): number => {
    const trimmed = line.trimStart();
    return (line.length - trimmed.length) / 2;
  };

  const keep = new Array(lines.length).fill(false);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('ref=@e') || line.includes(' "')) {
      keep[i] = true;
      let currentIndent = countIndent(line);
      for (let j = i - 1; j >= 0; j--) {
        const ancestorIndent = countIndent(lines[j]);
        if (ancestorIndent < currentIndent) {
          keep[j] = true;
          currentIndent = ancestorIndent;
          if (ancestorIndent === 0) break;
        }
      }
    }
  }

  const pruned = lines.filter((_, idx) => keep[idx]);
  if (pruned.length === 0) return '(no interactive elements)\n';
  return `${pruned.join('\n')}\n`;
}
