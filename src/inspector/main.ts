import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { TOOL_NAME, TOOL_VERSION, SCHEMA_VERSION, MATRIX_VIEWPORTS } from '../config/constants.js';
import { parseArgs } from '../cli/parser.js';
import { printHelp } from '../cli/help.js';
import { cleanRuns, readRun, createRun, persistRun, listRuns } from '../storage/runs.js';
import { selectSections, queryReport, outputView, evaluateAssertions } from '../reporting/views.js';
import { diffReports, diffInteractiveSnapshots } from '../reporting/diff.js';
import { serializeOutput } from '../reporting/formatters.js';
import {
  validateResolvedTargetUrl,
  validateCdpEndpoint,
  validateCustomHeaders,
} from '../security/url-guard.js';
import { resolveSafePath, assertFileDoesNotExist } from '../security/path-guard.js';
import { redactString } from '../security/redaction.js';
import { sanitizePromptInjection } from '../security/prompt-injection.js';
import { logInfo, logWarn, writeFileSecure } from '../utils/helpers.js';
import { acquireBrowser, clearManagedSession } from '../cdp/browser.js';
import { inspectPage, parseStorageStatePayload } from './inspect-page.js';
import { InspectorError, UsageError } from '../errors/errors.js';

function buildInteractionDeltaPayload(report: any): any {
  const interactions = report.interactions;
  const delta: any = diffInteractiveSnapshots(
    interactions?.beforeSnapshot?.interactive?.items ?? [],
    interactions?.afterSnapshot?.interactive?.items ?? report.interactive?.items ?? [],
    interactions?.beforeSnapshot?.interactiveTreeText ?? '',
    interactions?.afterSnapshot?.interactiveTreeText ?? report.interactiveTreeText ?? '',
  );
  const rawActions = interactions?.actions;
  const hasActions = Array.isArray(rawActions) && rawActions.length > 0;
  if (hasActions) {
    delta.actions = rawActions.map((a: any) => ({
      type: a.type,
      target: a.value || a.target?.name || a.target?.id || '@ref',
      status: a.status,
      ...(a.effect ? { effect: a.effect } : {}),
      ...(a.settledAfterMs !== undefined ? { settledAfterMs: a.settledAfterMs } : {}),
      ...(a.note ? { note: a.note } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
    }));
  }
  const hasNonPerformed =
    hasActions && rawActions.some((a: any) => a.status === 'skipped' || a.status === 'failed');
  if (hasNonPerformed || interactions?.diff?.scrollChanged === true) {
    delta.scrollChanged = Boolean(interactions?.diff?.scrollChanged);
  }
  if (typeof report?.run?.id === 'string' && report.run.id) {
    delta.runId = report.run.id;
  }
  return delta;
}

function resolveScreenshotTarget(
  rawValue: string,
  options: any,
): { isDirectory: boolean; resolved: string } {
  const resolved = resolveSafePath(rawValue, options, '--screenshot');
  const trimmed = rawValue.trim();
  const hasTrailingSep = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const exists = fs.existsSync(resolved);
  const isExistingDir = exists && fs.statSync(resolved).isDirectory();
  if (hasTrailingSep || isExistingDir) {
    if (exists && !isExistingDir) {
      throw new UsageError(`--screenshot directory path exists as a file: ${resolved}`);
    }
    return { isDirectory: true, resolved };
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    throw new UsageError(
      `--screenshot file path must end with .png, .jpg, .jpeg, or .webp (or end with '/' / '\\\\' for a directory): ${rawValue}`,
    );
  }
  if (!options.overwrite) {
    assertFileDoesNotExist(resolved);
  }
  return { isDirectory: false, resolved };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let options: any;
  try {
    options = parseArgs(argv);
  } catch (error: any) {
    process.stderr.write(`${TOOL_NAME}: ${redactString(error.message)}\n`);
    process.exitCode = error.exitCode || 2;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  if (options.version) {
    process.stdout.write(`${TOOL_NAME} ${TOOL_VERSION}\n`);
    return;
  }

  let browserInfo: any = null;
  let activeRun: any = null;
  let cleaning: Promise<void> | null = null;
  const controller = new AbortController();
  options.signal = controller.signal;
  let signalExitCode: number | undefined;
  const cleanupErrors: any[] = [];
  const cleanup = () => {
    if (!cleaning) {
      cleaning = (async () => {
        if (browserInfo) await browserInfo.cleanup();
      })().catch((error) => {
        cleanupErrors.push(error);
      });
    }
    return cleaning;
  };
  const interrupt = (exitCode: number) => {
    if (controller.signal.aborted) return;
    signalExitCode = exitCode;
    controller.abort(new InspectorError('Inspection interrupted', 'INTERRUPTED'));
    // Acquisition cleans its own partial resources; do not memoize cleanup before it returns.
    if (browserInfo) void cleanup();
  };
  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  const onBreak = () => interrupt(130);
  const onHangup = () => interrupt(129);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  process.on('SIGBREAK', onBreak);
  process.on('SIGHUP', onHangup);
  try {
    if (options.command === 'runs') {
      const catalog = await listRuns(options);
      const text = `Storage: ${catalog.directory}\n${
        catalog.runs.length
          ? catalog.runs
              .map((run: any) => `${run.profileId ?? 'legacy'}  ${run.id}\n  ${run.directory}`)
              .join('\n')
          : 'No saved runs.'
      }\n`;
      process.stdout.write(
        options.format === 'text'
          ? serializeOutput(text, options)
          : serializeOutput(catalog, {
              ...options,
              maxOutput: options.explicitMaxOutput ? options.maxOutput : 0,
            }),
      );
      return;
    }
    if (options.command === 'clean') {
      const result = await cleanRuns(options);
      if (options.format === 'text') {
        let text = `${result.message}\n`;
        if (result.failures?.length) {
          text += `Failed to clean:\n${result.failures.map((f: string) => `  ${f}`).join('\n')}\n`;
        }
        process.stdout.write(text);
      } else {
        process.stdout.write(`${JSON.stringify(result, null, options.pretty ? 2 : 0)}\n`);
      }
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (options.command === 'show') {
      const saved = await readRun(options.runIds[0], options);
      if (
        options.delta &&
        (saved.interactions?.beforeSnapshot || saved.interactions?.afterSnapshot)
      ) {
        const delta = buildInteractionDeltaPayload(saved);
        process.stdout.write(serializeOutput(delta, options));
        return;
      }
      const view =
        (options.full || options.include || options.exclude) && !options.query
          ? selectSections(saved, options)
          : queryReport(saved, options.query, options);
      process.stdout.write(serializeOutput(view, options));
      return;
    }
    if (options.command === 'diff') {
      const before = await readRun(options.runIds[0], options);
      const after = await readRun(options.runIds[1], options);
      if (options.delta) {
        const delta = diffInteractiveSnapshots(
          before.interactive?.items ?? [],
          after.interactive?.items ?? [],
          before.interactiveTreeText ?? '',
          after.interactiveTreeText ?? '',
        );
        process.stdout.write(serializeOutput(delta, options));
        return;
      }
      const diff = diffReports(before, after);
      const diffOutput = options.summaryOnly
        ? {
            ok: diff.ok,
            schemaVersion: diff.schemaVersion,
            before: diff.before,
            after: diff.after,
            summary: diff.summary,
            truncated: diff.truncated,
            note: diff.note,
          }
        : diff;
      process.stdout.write(serializeOutput(diffOutput, { ...options, full: false, include: null }));
      return;
    }

    if (options.clearSession && !options.url) {
      const result = await clearManagedSession(options, (message: string) =>
        logInfo(options, message),
      );
      if (options.format === 'text') {
        process.stdout.write(
          `[agentsEye] Cleared managed session for profile ${result.profileId}\n`,
        );
      } else {
        process.stdout.write(
          `${JSON.stringify({ ok: true, profileId: result.profileId, cleared: result.cleared, message: 'Cleared session data' }, null, options.pretty ? 2 : 0)}\n`,
        );
      }
      return;
    }

    // Validate local options and output paths before resolving DNS or allocating browser/storage state.
    validateCustomHeaders(options.headers);
    if (options.cdp) validateCdpEndpoint(options.cdp, options.allowRemoteCdp);
    if (options.storageState) {
      const storageStatePath = resolveSafePath(options.storageState, options, '--storage-state');
      let rawJson: unknown;
      try {
        const text = await fsp.readFile(storageStatePath, 'utf8');
        rawJson = JSON.parse(text);
      } catch (err: any) {
        if (err instanceof UsageError) throw err;
        throw new UsageError(
          `Unable to read valid JSON from --storage-state (${storageStatePath}): ${err.code || 'INVALID_JSON'}`,
        );
      }
      options.storageStateData = parseStorageStatePayload(rawJson);
    }
    const outPath = options.out ? resolveSafePath(options.out, options, '--out') : null;
    if (outPath) {
      if (fs.existsSync(outPath) && fs.statSync(outPath).isDirectory()) {
        throw new UsageError(`--out path is a directory: ${outPath}`);
      }
      if (!options.overwrite) assertFileDoesNotExist(outPath);
    }
    const screenshotTarget = options.screenshot
      ? resolveScreenshotTarget(options.screenshot, options)
      : null;
    // Resolve before launching: malformed/metadata targets must never open a browser.
    await validateResolvedTargetUrl(options.url, {
      timeoutMs: options.timeoutMs,
      signal: controller.signal,
    });
    if (options.redact === 'none')
      logWarn(options, 'redaction is disabled; saved reports may contain secrets');
    if (options.noSandbox) logWarn(options, '--no-sandbox disables Chromium process isolation');
    if (options.ignoreCertificateErrors) logWarn(options, 'TLS certificate errors will be ignored');
    if (options.explore || options.actions.length) {
      logWarn(
        options,
        'interactions are opt-in and may have application side effects; use only on trusted applications',
      );
    }

    controller.signal.throwIfAborted();
    if (options.clearSession) {
      await clearManagedSession(options, (message: string) => logInfo(options, message));
    }
    if (options.private) activeRun = await createRun(options);
    controller.signal.throwIfAborted();
    browserInfo = await acquireBrowser(options, (message: string) => logInfo(options, message));
    controller.signal.throwIfAborted();
    if (!activeRun) activeRun = await createRun({ ...options, profileId: browserInfo.profileId });
    controller.signal.throwIfAborted();
    activeRun.browserMode = browserInfo.browserMode;
    const cdp = browserInfo.cdp;
    const viewports = options.matrix
      ? (options.customViewports ?? MATRIX_VIEWPORTS)
      : [options.viewport];
    const snapshots: any[] = [];
    const seenViewportFilenames = new Set<string>();
    for (const [index, viewport] of viewports.entries()) {
      controller.signal.throwIfAborted();
      const baseFilename = `viewport-${viewport.width}x${viewport.height}`;
      const filename = seenViewportFilenames.has(baseFilename)
        ? `${baseFilename}-${index}.${options.screenshotFormat}`
        : `${baseFilename}.${options.screenshotFormat}`;
      seenViewportFilenames.add(baseFilename);

      const runOptions = {
        ...options,
        login: Boolean(options.login && index === 0),
        viewport: { ...viewport, dpr: options.viewport.dpr ?? viewport.dpr ?? 1 },
        // Each matrix entry owns one screenshot; user-specified output is copied
        // afterwards to avoid overwriting it on the second viewport.
        screenshot: options.private ? null : path.join(activeRun.directory, filename),
        artifactDirectory: activeRun.directory,
      };
      if (options.matrix) {
        logInfo(
          options,
          `Inspecting viewport ${viewport.width}x${viewport.height} (${index + 1}/${viewports.length})`,
        );
      }
      snapshots.push(await inspectPage(cdp, runOptions, browserInfo));
    }
    let report = snapshots[0];
    if (options.matrix) {
      report = {
        ...snapshots[0],
        meta: snapshots[0].meta
          ? {
              ...snapshots[0].meta,
              truncation: snapshots[0].meta.truncation
                ? { ...snapshots[0].meta.truncation }
                : undefined,
            }
          : snapshots[0].meta,
        warnings: [...(snapshots[0].warnings ?? [])],
        screenshots: [...(snapshots[0].screenshots ?? [])],
      };
      const mergedWarnings = new Set<string>(report.warnings ?? []);
      for (let i = 1; i < snapshots.length; i += 1) {
        const snap = snapshots[i];
        const vp = snap.environment?.viewport;
        const label = vp ? `[${vp.width}x${vp.height}] ` : `[viewport ${i + 1}] `;
        for (const warning of snap.warnings ?? []) {
          if (!mergedWarnings.has(warning)) {
            mergedWarnings.add(`${label}${warning}`);
          }
        }
      }
      report.warnings = Array.from(mergedWarnings);
      const anyScreenshotsTruncated = snapshots.some((snap: any) =>
        Boolean(snap.meta?.truncation?.screenshots),
      );
      if (report.meta?.truncation) {
        report.meta.truncation.screenshots = Boolean(
          report.meta.truncation.screenshots || anyScreenshotsTruncated,
        );
      }
      report.matrix = {
        snapshots: snapshots.map((snapshot) => ({ ...snapshot })),
        differences: snapshots.slice(1).map((snapshot) => diffReports(snapshots[0], snapshot)),
      };
      report.screenshots = snapshots.flatMap((snapshot) => snapshot.screenshots ?? []);
      const anyInjection = snapshots.some((snap: any) =>
        Boolean(snap.security?.promptInjectionDetected),
      );
      const anyCritical = snapshots.some((snap: any) => snap.security?.threatLevel === 'critical');
      const anyHigh = snapshots.some((snap: any) => snap.security?.threatLevel === 'high');
      const anyMed = snapshots.some(
        (snap: any) =>
          snap.security?.threatLevel === 'medium' || snap.security?.threatLevel === 'warn',
      );
      const threatLevel: 'clean' | 'medium' | 'high' | 'critical' = anyCritical
        ? 'critical'
        : anyHigh
          ? 'high'
          : anyMed
            ? 'medium'
            : 'clean';
      const allFindings = snapshots.flatMap((snap: any) => snap.security?.findings ?? []);
      const mergedFindings = allFindings.slice(0, 10);
      const findingsCount = snapshots.reduce(
        (sum: number, snap: any) =>
          sum + (snap.security?.findingsCount ?? snap.security?.findings?.length ?? 0),
        0,
      );
      if (anyInjection || snapshots[0].security) {
        const mergedMode = snapshots.some((snap: any) => snap.security?.mode === 'warn')
          ? 'warn'
          : snapshots[0].security?.mode;
        report.security = {
          ...(snapshots[0].security || {}),
          promptInjectionDetected: anyInjection,
          threatLevel: anyInjection
            ? threatLevel
            : snapshots[0].security?.threatLevel && snapshots[0].security.threatLevel !== 'none'
              ? snapshots[0].security.threatLevel
              : 'clean',
          ...(mergedMode ? { mode: mergedMode } : {}),
          findingsCount: Math.max(snapshots[0].security?.findingsCount ?? 0, findingsCount),
          ...(allFindings.length > 0 ? { findings: mergedFindings } : {}),
        };
      }
    }
    if (screenshotTarget && report.screenshots.length) {
      controller.signal.throwIfAborted();
      const destination = screenshotTarget.isDirectory
        ? path.join(screenshotTarget.resolved, `${activeRun.id}.${options.screenshotFormat}`)
        : screenshotTarget.resolved;
      await writeFileSecure(destination, await fsp.readFile(report.screenshots[0].path), {
        overwrite: Boolean(options.overwrite),
      });
      report.screenshots.push({ ...report.screenshots[0], role: 'output', path: destination });
    }
    report.durationMs = snapshots.reduce(
      (total: number, snapshot: any) => total + snapshot.durationMs,
      0,
    );
    controller.signal.throwIfAborted();
    if (options.private) {
      report.run = activeRun;
      logInfo(options, `Private run ${activeRun.id}: temporary data will be removed on exit`);
    } else {
      if (!options.ephemeral && typeof report.screenshots?.[0]?.path === 'string') {
        activeRun.screenshot = report.screenshots[0].path;
      }
      await persistRun(report, activeRun);
      logInfo(options, `Saved run ${activeRun.id}: ${activeRun.report}`);
    }
    if (outPath) {
      controller.signal.throwIfAborted();
      // --out is the comprehensive report; stdout remains an agent view.
      await writeFileSecure(
        outPath,
        JSON.stringify(selectSections(report, options), null, options.pretty ? 2 : 0),
        { overwrite: Boolean(options.overwrite) },
      );
    }
    const assertions =
      Array.isArray(options.assertRules) && options.assertRules.length > 0
        ? evaluateAssertions(report, options.assertRules)
        : null;
    if (
      options.delta &&
      (report.interactions?.beforeSnapshot || report.interactions?.afterSnapshot)
    ) {
      const delta = buildInteractionDeltaPayload(report);
      const deltaPayload = assertions ? { ...delta, assertions } : delta;
      process.stdout.write(serializeOutput(deltaPayload, options));
      if (!report.ok || (assertions && !assertions.ok)) process.exitCode = 1;
      return;
    }
    const include = options.include ?? options.only;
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
    const hasInteractionActions =
      options.actions &&
      options.actions.length > 0 &&
      !(options.exclude || []).includes('interactions') &&
      isInteractionsIncluded;
    const view = outputView(report, options);
    const outPayload =
      assertions && view && typeof view === 'object' && !Array.isArray(view)
        ? { ...view, assertions }
        : view;
    process.stdout.write(
      serializeOutput(outPayload, {
        ...options,
        interactionActions: hasInteractionActions ? report.interactions?.actions : undefined,
      }),
    );
    if (!report.ok || (assertions && !assertions.ok)) process.exitCode = 1;
  } catch (error: any) {
    if (controller.signal.aborted) {
      if (error.cleanupIncomplete || error.code === 'BROWSER_CLEANUP_FAILED')
        cleanupErrors.push(error);
      return;
    }
    const isUsageError = error?.exitCode === 2 || error?.name === 'UsageError';
    if (!options.private && activeRun && isUsageError && !fs.existsSync(activeRun.report)) {
      await fsp.rm(activeRun.directory, { recursive: true, force: true }).catch(() => {});
      activeRun = null;
    }
    let errorMessage = redactString(error.message, options?.redact ?? 'sensitive');
    errorMessage = String(
      sanitizePromptInjection(errorMessage, options?.sanitizeInjections ?? 'neutralize'),
    );
    const payload = {
      ok: false,
      schemaVersion: SCHEMA_VERSION,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      generatedAt: new Date().toISOString(),
      run: activeRun,
      error: {
        code: error.code || 'ERROR',
        message: errorMessage,
      },
    };
    if (!options.private && activeRun && !isUsageError && !fs.existsSync(activeRun.report)) {
      await persistRun(payload, activeRun).catch(() => {});
    }
    process.stdout.write(serializeOutput(payload, options));
    process.stderr.write(`${TOOL_NAME}: ${errorMessage}\n`);
    process.exitCode = error.exitCode || 1;
  } finally {
    await cleanup();
    if (options?.ephemeral && activeRun?.directory) {
      const directory = activeRun.temporaryDirectory ?? activeRun.directory;
      try {
        await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        await fsp.rmdir(path.dirname(directory)).catch(() => {});
      } catch (error: any) {
        cleanupErrors.push(error);
      }
    }
    for (const error of cleanupErrors) {
      logWarn({ ...options, quiet: false }, `Cleanup incomplete: ${redactString(error.message)}`);
      process.exitCode = process.exitCode || 1;
    }
    if (signalExitCode) process.exitCode = signalExitCode;
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
    process.removeListener('SIGBREAK', onBreak);
    process.removeListener('SIGHUP', onHangup);
  }
}
