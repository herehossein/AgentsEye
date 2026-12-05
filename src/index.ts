import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  DEFAULTS,
  DEFAULT_MAX_OUTPUT,
  DEFAULT_SUMMARY_INTERACTIVE_LIMIT,
  FOCUS_SLICES,
  MATRIX_VIEWPORTS,
  REF_ATTR,
  REF_PREFIX,
  REF_REGEX,
  REF_REGISTRY_SLOT,
  SCHEMA_VERSION,
  TAILWIND_VIEWPORTS,
  TOOL_NAME,
  TOOL_VERSION,
} from './config/constants.js';

import { parseArgs, parseViewport, validateElementLocator } from './cli/parser.js';

import {
  compactDom,
  evaluateAssertions,
  focusReport,
  minimalSummary,
  outputView,
  queryReport,
  selectSections,
} from './reporting/views.js';

import {
  formatText,
  serializeOutput,
  formatActionTarget,
  formatInteractiveTreeText,
  formatInteractiveDeltaText,
  compactInteractiveTree,
  truncateOutput,
} from './reporting/formatters.js';

import { diffReports, computeUnifiedTextDiff, diffInteractiveSnapshots } from './reporting/diff.js';

import { redactReport, redactString, redactUrl } from './security/redaction.js';

import {
  auditAndSanitizeReport,
  neutralizeControlTokens,
  sanitizePromptInjection,
  scanPromptInjection,
  wrapContentBoundaries,
} from './security/prompt-injection.js';

import {
  isMetadataHost,
  isPrivateHost,
  validateBrowserArg,
  validateCdpEndpoint,
  validateResolvedHostname,
  validateResolvedTargetUrl,
  validateTargetUrl,
} from './security/url-guard.js';

import { resolveSafePath, validateRunId } from './security/path-guard.js';

import { cleanRuns, createRun, persistRun, readRun } from './storage/runs.js';

import { evaluate, connectCdp } from './cdp/client.js';

import {
  attachToCdp,
  findBrowser,
  launchBrowser,
  clearManagedSession,
  getManagedProfileInfo,
} from './cdp/browser.js';

import {
  attachCaptureHandlers,
  installRequestGuard,
  preparePage,
  waitForNetworkIdle,
} from './cdp/capture.js';

import {
  collectPerformance,
  installPerformanceObservers,
  takeScreenshot,
} from './cdp/collectors.js';

import { inPageProbe, makeProbeConfig } from './probes/dom-probe.js';

import { inPageInteractionProbe, interactionSafety } from './probes/interaction-probe.js';

import { inPagePerformanceObserver } from './probes/perf-observer-probe.js';

import {
  cleanupDomRefs,
  diffInteractionSnapshots,
  DOM_CLEANUP_SCRIPT,
  performInteractions,
} from './interactions/runner.js';

import {
  inspectPage,
  detectAuthStatus,
  computeNavigationDivergence,
  parseStorageStatePayload,
} from './inspector/inspect-page.js';

import { main } from './inspector/main.js';

export type { AuthStatus, AuthReport } from './types/report.js';

export {
  parseArgs,
  parseViewport,
  validateElementLocator,
  selectSections,
  redactReport,
  redactString,
  redactUrl,
  makeProbeConfig,
  inPageProbe,
  evaluate,
  findBrowser,
  minimalSummary,
  compactDom,
  focusReport,
  queryReport,
  evaluateAssertions,
  diffReports,
  computeUnifiedTextDiff,
  diffInteractiveSnapshots,
  readRun,
  createRun,
  persistRun,
  cleanRuns,
  validateRunId,
  validateResolvedTargetUrl,
  validateResolvedHostname,
  attachToCdp,
  attachCaptureHandlers,
  preparePage,
  waitForNetworkIdle,
  isMetadataHost,
  isPrivateHost,
  validateTargetUrl,
  validateCdpEndpoint,
  connectCdp,
  launchBrowser,
  clearManagedSession,
  getManagedProfileInfo,
  installRequestGuard,
  inspectPage,
  detectAuthStatus,
  computeNavigationDivergence,
  parseStorageStatePayload,
  performInteractions,
  cleanupDomRefs,
  DOM_CLEANUP_SCRIPT,
  installPerformanceObservers,
  collectPerformance,
  takeScreenshot,
  interactionSafety,
  inPageInteractionProbe,
  diffInteractionSnapshots,
  inPagePerformanceObserver,
  formatText,
  serializeOutput,
  formatActionTarget,
  formatInteractiveTreeText,
  formatInteractiveDeltaText,
  compactInteractiveTree,
  truncateOutput,
  outputView,
  validateBrowserArg,
  resolveSafePath,
  neutralizeControlTokens,
  wrapContentBoundaries,
  scanPromptInjection,
  sanitizePromptInjection,
  auditAndSanitizeReport,
  TAILWIND_VIEWPORTS,
  MATRIX_VIEWPORTS,
  DEFAULTS,
  TOOL_NAME,
  TOOL_VERSION,
  SCHEMA_VERSION,
  REF_PREFIX,
  REF_REGEX,
  REF_ATTR,
  REF_REGISTRY_SLOT,
  DEFAULT_SUMMARY_INTERACTIVE_LIMIT,
  DEFAULT_MAX_OUTPUT,
  FOCUS_SLICES,
  main,
};

let entryPath = process.argv[1];
if (entryPath) {
  try {
    entryPath = fs.realpathSync(entryPath);
  } catch {
    entryPath = path.resolve(entryPath);
  }
}

if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
  main().catch((error: any) => {
    process.stderr.write(`${TOOL_NAME}: fatal: ${redactString(error?.message || error)}\n`);
    process.exitCode = 1;
  });
}
