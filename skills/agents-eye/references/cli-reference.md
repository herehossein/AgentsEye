# agentsEye CLI Reference

> **Tool**: `agentsEye` v2.9.1  
> **Node.js**: `>= 22.0.0` (native WebSocket, `node:fs/promises`, `node:crypto`)  
> **Protocol**: Chromium DevTools Protocol (CDP) over native loopback WebSocket  

This reference documentation details all command-line interface commands, arguments, option flags, output slices, redaction modes, and exit codes for `agentsEye`.

## Contents

- [1. Invocation Syntax](#1-invocation-syntax) · [2. Core Commands](#2-core-commands) · [3. CLI Flags by Category](#3-cli-flags-by-category)
  - [A. Target & Browser](#a-target--browser-configuration) · [B. Viewports](#b-viewports--responsive-emulation) · [C. Network & Auth](#c-network--authentication) · [D. Loading & Waits](#d-loading--synchronization) · [E. DOM & A11y](#e-dom--accessibility-extraction) · [F. Interactions](#f-interactions--state-exploration) · [G. Responsive](#g-responsive-analysis) · [H. Output Slices & Formats](#h-output-slices--formats) · [I. Privacy & Redaction](#i-data-privacy--redaction-modes)
- [4. Output Slices (`--focus`)](#4-output-slices---focus-slice) · [5. Offline `show` Queries](#5-offline-inspection--dotted-path-queries-show) · [6. Exit Codes](#6-exit-codes--agent-decision-table)

---

## 1. Invocation Syntax

```bash
# Direct execution via Node.js
node agentsEye.mjs <url> [options]

# Interactive headed login to persist session in managed profile
node agentsEye.mjs <url> --login

# Wipe stored managed profile tokens and session data (standalone or with inspection)
node agentsEye.mjs --clear-session
node agentsEye.mjs <url> --clear-session

# List storage/profile folders and exact retained run IDs (no browser; full JSON by default)
node agentsEye.mjs runs [--format text] [--no-max-output]

# Offline run inspection (zero browser launch)
node agentsEye.mjs show <run-id> [slice|property.path]

# Offline run comparison (zero browser launch)
node agentsEye.mjs diff <before-run-id> <after-run-id>
node agentsEye.mjs --diff <before-run-id> <after-run-id>
```

---

## 2. Core Commands

| Command | Syntax | Description |
| :--- | :--- | :--- |
| **`inspect` (default)** | `node agentsEye.mjs <url> [options]` | Uses an authorized personal browser or a persistent managed fallback in a new background tab. Retains per-profile session reports in fixed user storage (OS temp with `--temp`) and emits compact `minimalSummary` JSON; `--private` uses disposable state/in-memory output instead. |
| **`runs`** | `node agentsEye.mjs runs [--format text]` | Lists the storage location, exact run IDs and profile folders across projects, plus discoverable OS-temp/current-workspace legacy reports. Uncapped JSON by default unless `--max-output` is passed; never launches a browser. |
| **`show`** | `node agentsEye.mjs show <run-id> [slice\|dotted.path]` | Reads a saved run from disk **without launching Chromium**. Outputs the minimal summary, a focused slice (`issues`, `forms`, `dom`, `network`, `perf`, `console`, `storage`, `interactive`, `session`), or queries a deep nested JSON path (e.g. `page.metrics.overflowElements`). |
| **`diff`** | `node agentsEye.mjs diff <run-1> <run-2>` | Compares two saved runs offline. Produces a structural delta report showing added/removed DOM nodes, bounding box shifts, computed style alterations, and newly introduced console/layout errors. |
| **`clean`** | `node agentsEye.mjs clean <run-id>...` \| `clean --older-than <dur>` \| `clean --all` | Removes matching report directories, never browser profiles; concurrent operations may overcount. Broad modes can include other projects' native/OS-temp/legacy reports. Prefer task IDs; bare `clean` deletes nothing and exits `2`. In text mode, failure paths and reasons are printed and exit `1` is set. |
| **`help`** | `node agentsEye.mjs --help`, `-h` | Prints the complete built-in command help and flag options. |
| **`version`** | `node agentsEye.mjs --version`, `-V` | Displays CLI and schema versions. |

---

## 3. CLI Flags by Category

### A. Target & Browser Configuration

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `<url>` | string (Required) | *None* | Target `http://` or `https://` URL. Subjected to DNS preflight checks before browser launch. |
| `--cdp` | `<http-or-ws-url>` | `null` | Explicit attachment keeps the isolated default: a fresh incognito context/tab, not existing logged-in tabs or their cookies/storage. Browser-level HTTP or WebSocket endpoints only; page endpoints are rejected. `--private --cdp` also discards tool reports, leaving the external browser/profile intact. |
| `--allow-remote-cdp`| boolean | `false` | Permits non-loopback endpoints for `--cdp`. *(Unsafe: transmits unencrypted CDP over network).* |
| `--browser` | `<path\|command>` | Auto-detected | Explicit path or command for Chromium, Google Chrome, Microsoft Edge, or Brave. |
| `--managed` | boolean | `false` | Bypasses personal discovery and uses a dedicated persistent agentsEye profile with independent logins; --managed is incompatible with --private, --incognito, and --cdp. The managed inspection lock prevents concurrent leases (retries briefly and reclaims dead PIDs or empty locks older than 30s). |
| `--login`, `--interactive-login` | boolean | `false` | Launches headed managed mode for interactive user login; sets `loginTimeoutMs` to `120,000 ms` (2 minutes) for the login wait while keeping `timeoutMs` (navigation/DNS/CDP/selector waits) at `30,000 ms` unless `--timeout <ms>` is passed (which overrides both). Warns and proceeds on login timeout; waits for session tokens/cookies, login URL transition, or pressing Enter in the terminal; persists session in `profiles/<profileId>/browser/` for subsequent runs. Incompatible with `--private`, `--incognito`, and `--cdp`. |
| `--clear-session` | boolean | `false` | Wipes stored session cookies, tokens, and browser profile data from `profiles/<profileId>/browser/` for the active managed profile. Can run standalone without a `<url>` or before an inspection run. Incompatible with `--private`, `--incognito`, and `--cdp`. Rejects with `BROWSER_PROFILE_BUSY` if the profile is currently in use. |
| `--browser-arg` | `<arg>` | `[]` | Repeatable: pass one additional startup argument per occurrence to newly launched Chromium (also `--browser-arg=<arg>`). No effect with `--cdp` or reused browsers. Dangerous and ownership-switch overrides are rejected; see the [security model](security-model.md). |
| `--headed` | boolean | `false` | Makes a newly launched browser visible. Newly launched `--managed --headed` windows are left running for ordinary manual login; newly launched headless managed browsers close gracefully, keeping their profile. Does not restart an attached browser. |
| `--no-sandbox` | boolean | `false` | Passes `--no-sandbox` to Chromium. Useful in root Docker environments. *(Unsafe).* |
| `--ignore-certificate-errors` | boolean | `false` | Accepts invalid or self-signed TLS/SSL certificates. *(Unsafe).* |
| `--no-proxy` | boolean | `false` | Disables system proxy configurations for direct loopback connections. |
| `--disable-cache` | boolean | `false` | Bypasses Chromium HTTP network cache on all requests. |

Browser mode switches (--managed, --private, --incognito, --login, --clear-session) are inspection-only; runs, show, diff, and clean reject them.

Default discovery reads only supported `DevToolsActivePort` files in known personal Chromium roots and connects directly to their strict loopback browser WebSockets. In Chrome 144+, enable `chrome://inspect/#remote-debugging` and approve the native prompt; current Edge has native opt-in without a promised minimum version. Closed/unconfigured personal browsers are not forcibly launched. No preference changes, permission bypass, profile copying or forced restart is attempted; unavailable/unauthorized endpoints fall back to the dedicated managed profile.

Both shared modes create an owned new background tab, not an existing/active tab; the default context is not necessarily the foreground GUI profile. Cookies/localStorage are shared, but existing tab sessionStorage/in-memory state is not. Visiting can indirectly mutate shared auth/storage. Shared contexts never receive global permission/download overrides, and existing attached browsers stay running. See [browser profiles and retention](browser-profiles-and-retention.md) for storage paths, consent, tab ownership and stale-lock recovery.

### B. Viewports & Responsive Emulation

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--viewport` | `<WxH\|preset>` | `375x667` | Emulated viewport resolution in CSS pixels. Defaults to mobile-first baseline (`375x667`, `mobile: true`). Supports presets (`mobile`, `sm`, `md`, `lg`, `xl`, `2xl`, `desktop` (`1280x800`), `tablet` (`768x1024`)) or custom dimensions (`<WxH>`, e.g. `412x915`, `1920x1080`). For custom dimensions, widths `< 768px` infer `mobile: true`. |
| `--width` | `<px>` | `375` | Explicit viewport width in CSS pixels. Widths `< 768px` infer `mobile: true` unless overridden. |
| `--height` | `<px>` | `667` | Explicit viewport height in CSS pixels. |
| `--dpr` | `<n>` | `1` | Device pixel ratio (e.g. `2` or `3` for Retina/High-DPI displays). |
| `--mobile` | boolean | `true` | Enables mobile browser viewport meta tag interpretation. Enabled by default under mobile-first philosophy. |
| `--desktop`, `--no-mobile` | boolean | `false` | Explicitly disables mobile browser emulation (desktop mode; defaults viewport dimensions to `1280x800` unless overridden). |
| `--touch` | boolean | `false` | Enables touch event emulation and touch hit-testing. Automatically enabled when mobile emulation is active. |
| `--target-size` | `wcag \| hig` | `wcag` | Touch-target `small-touch-target` issue threshold on touch/mobile runs: `wcag` (`< 24x24` CSS px per WCAG 2.2 SC 2.5.8; controls in the `24–44` px band are aggregated via `page.metrics.touchTargetsBelow44`) or `hig` (`< 44x44` CSS px). Mobile-first `375x667` default is unchanged. |
| `--user-agent` | `<string>` | Default browser UA | Custom `User-Agent` HTTP header and navigator string. |
| `--color-scheme` | `light \| dark` | System default | Emulates `prefers-color-scheme` CSS media feature. |
| `--reduced-motion` | `reduce \| no-preference` | System default | Emulates `prefers-reduced-motion` CSS media feature. |
| `--timezone` | `<IANA_ID>` | System default | Overrides timezone emulation (e.g., `America/New_York`, `Asia/Tehran`). Requires isolated `--private` or `--cdp` mode; skipped with a warning in shared personal/managed modes. |
| `--locale` | `<bcp47>` | System default | Overrides the host ICU locale for locale-sensitive formatting via `Emulation.setLocaleOverride` (e.g. `en-US`, `fa-IR`). Requires isolated `--private` or `--cdp` mode; skipped with a warning in shared personal/managed modes. Does not change browser UI language, HTTP `Accept-Language`, or document RTL direction. |

### C. Network & Authentication

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--header` | `"Name: Value"` | `null` | Custom HTTP request header. **Repeatable**. For intercepted requests, custom values are added only when the URL origin matches the initial target (scheme, hostname, port), including same-origin assets; matching header names are stripped on cross-origin requests, including CDNs. Rejects routing/framing headers (`Host`, `:authority`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Proxy-Connection`, `Upgrade`, `TE`, `Trailer`), CR/LF, NUL, control characters, and non-ISO-8859-1 values with exit `2` before DNS or browser launch. |
| `--storage-state` | `<path>` | `null` | Loads a Playwright/`agent-browser`-compatible JSON state file (`{ cookies?, origins?: [{ origin, localStorage?, sessionStorage? }] }`) validated via path guard before launch. Seeds only cookies and storage entries matching the initial target origin/host; cross-origin entries are skipped with a warning. Injected values are excluded from `meta.options` and pass through normal report redaction. |
| `--local-storage` | `<key=value>` | `[]` | **Repeatable**. Seeds a `localStorage` entry before navigation via `Page.addScriptToEvaluateOnNewDocument`, strictly guarded by `location.origin === targetOrigin`. Only key names (never values) appear in `meta.options`; rejects CR/LF/NUL and empty keys with exit `2`. |
| `--no-network` | boolean | `false` | Disables network request telemetry retention (network quiet window is still observed). |
| `--block` | `<pattern>` | `null` | Blocks URLs matching wildcard pattern (e.g. `*analytics*`) across main-document navigations, redirects, iframes, and subresources. Repeatable. |

### D. Loading & Synchronization

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--timeout` | `<ms>` | `30000` | DNS preflight resolution (`DNS_TIMEOUT`), navigation/probe timeout and the budget for each selector wait, not a whole-run deadline. |
| `--wait-for` | `<css-selector>` | `null` | Checks main-document selector existence before actions, not visibility (unless `--wait-visible` is passed) or shadow/iframe content. Timeout warns and continues inspection. |
| `--wait-after` | `<css-selector>` | `null` | Waits once after the action/exploration sequence for main-document selector existence. Requires a performed explicit action and a performed final action; read-only/exploration-only runs, skipped/failed endings and safety stops do not wait. Uses `--timeout`; timeout or selector/context errors warn and continue inspection without changing action status. Document or URL changes stop waiting. No visibility (unless `--wait-visible` is passed), shadow/iframe or semantic-ref matching. Refreshes the terminal snapshot and diffs; see [post-action readiness](interactive-refs-guide.md#post-action-readiness). |
| `--wait-visible` | boolean | `false` | Requires `--wait-for` and `--wait-after` selectors to match a rendered, visible element (`display !== 'none'`, `visibility !== 'hidden'`, `opacity > 0`, non-zero bounding box) rather than DOM presence alone. |
| `--wait-ms` | `<ms>` | `400` | Additional settling delay in milliseconds after load and network-idle. |
| `--action-settle-ms` | `<ms>` | `2000` | Maximum bounded post-action settle window per interaction (ignoring pre-existing/persistent SSE/WebSocket/HMR streams). |
| `--idle-ms` | `<ms>` | `500` | Network-idle quiet window. Probe considers network idle when 0 in-flight requests remain for this duration. |
| `--no-network-idle` | boolean | `false` | Skips the network-idle quiet window check and inspects immediately upon `DOMContentLoaded`/`load`. |

### E. DOM & Accessibility Extraction

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--selector` | `<css-selector>` | `documentElement`| Scopes inspection to the subtree matching this selector. |
| `--all-matches` | boolean | `false` | When `--selector` is passed, inspects every matching element as an array in `dom.tree` (`dom.matchCount` total; `dom.roots` added when >1 root is emitted). |
| `--max-nodes` | `<n>` | `3000` | Hard cap on total DOM nodes traversed to protect memory and token context. |
| `--max-depth` | `<n>` | `40` | Maximum tree traversal depth. |
| `--text-limit` | `<n>` | `160` | Maximum character length preserved per DOM node text content. |
| `--attribute-limit`| `<n>` | `24` | Maximum number of HTML attributes preserved per DOM element. |
| `--style-props` | `<list \| none>` | 30 common properties | Comma-separated list of computed CSS styles to capture (e.g. `display,overflow,position`). Default captures 30 common layout and typography properties (`DEFAULT_STYLE_PROPS`). Passing `--style-props` disables `compactStyles` to capture all listed properties. |
| `--visible-only` | boolean | `false` | Prunes visually hidden elements (`display: none`, `visibility: hidden`, `opacity: 0`). |
| `--no-shadow-dom` | boolean | `false` | Skips traversing open Shadow DOM roots. |
| `--no-iframes` | boolean | `false` | Skips expanding same-origin iframe document trees. |
| `--include-templates`| boolean | `false` | Traverses `<template>` fragment contents. |
| `--include-dev-overlay` | boolean | `false` | Includes framework dev overlays (`nextjs-portal`, `vite-error-overlay`) in `interactive`, `headings`, `landmarks`, `dom.tree`, and `issues` (excluded by default). |
| `--css-vars`, `--no-css-vars` | boolean | `true` | Controls collection of computed CSS custom properties (`--*`) on the root element (`--no-css-vars` disables collection). |
| `--interactive-scope`| `<css-selector>` | `null` | Scopes semantic ref allocation (`@e1`..`@eN`) and interactive element discovery to the specified container subtree (including containers inside open Shadow DOM roots). |
| `--a11y` | boolean | `false` | Opt-in extraction of the full Chromium Accessibility (AX) tree. |
| `--max-a11y-nodes` | `<n>` | `1000` | Cap on accessibility tree nodes returned. |

### F. Interactions & State Exploration

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--click` | `<selector\|@eN>` | `null` | Performs hit-test validation and dispatches a native pointer click on target CSS selector or semantic ref (`@e1`, `@e2`), recording DOM diff. |
| `--hover` | `<selector\|@eN>` | `null` | Dispatches native mouse pointer movement to selector or semantic ref bounding-box center. |
| `--scroll` | `<X,Y\|selector\|@eN>` | `null` | Dispatches native mouse wheel scroll deltas against the visual viewport center or underlying scroll container (with a `scrollBy` fallback when needed; marked `skipped` when `overflow: hidden/clip` or a scroll boundary blocks movement), or element-centric `scrollIntoView` for selector or semantic ref (`@eN`). |
| `--key` | `<name>` | `null` | Dispatches safe keyboard key event. Supports 12 keys: `Enter`, `Escape`, `Tab`, `Space`, `ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Home`, `End`, `PageUp`, `PageDown`. |
| `--explore` | boolean | `false` | Conservatively discovers and clicks interactive disclosure elements (menus, accordions, tabs) and logs before/after diffs. |
| `--max-explore` | `<n>` | `8` | Maximum number of exploratory clicks allowed (upper bound: 50). |
| `--allow-destructive`| boolean | `false` | Disables the destructive-label text blacklist for `--click`, `--key`, and `--explore`. *(Form submission, reset controls, navigation, and file inputs remain strictly blocked).* |

### G. Responsive Analysis

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--matrix` | boolean | `false` | Sequentially inspects standard Tailwind breakpoints: Mobile (`375x667`), `sm` (`640x800`), `md` (`768x1024`), `lg` (`1024x768`), `xl` (`1280x800`), and `2xl` (`1536x960`). Computes cross-breakpoint diffs and captures screenshots for each, resetting scroll position to `(0, 0)` per viewport unless `--scroll` is specified. |
| `--viewports` | `<list>` | `null` | Inspects a custom comma-separated list of viewports or presets (`mobile`, `sm`, `md`, `lg`, `xl`, `2xl`, `desktop`, `tablet`, or `WxH`, e.g. `375x667,sm,lg,1920x1080`). Automatically activates matrix mode. |
| `--diff` | `<id-1> <id-2>` | `null` | Offline structural comparison between two previous runs. |

### H. Output Slices & Formats

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--temp` | boolean | `false` | Relocates retained report artifacts to OS-temp `.agentsEye/profiles/<profileId>/sessions/`, not browser state. Does not delete reports on exit or make the browser profile private. |
| `--ephemeral` | boolean | `false` | Writes owned report artifacts, then attempts deletion on exit (including errors/catchable signals). Explicit export copies remain; does not purge persistent browser profiles. Cleanup is best-effort, not secure erasure. |
| `--compact`, `-c` | boolean | `false` | Prunes empty non-interactive structural wrappers from interactive element tree representation (deriving indentation from interactive ancestry rather than deep wrapper chains) and omits raw `network.requests` in `--focus network`. |
| `--depth` | `<n>` | `null` (unset) | Integer from `0` to `100` inclusive. Limits compact interactive tree display (`--focus interactive --compact`), not DOM traversal (`--max-depth`) or collected JSON `interactive.items`. |
| `--delta` | boolean | `false` | Computes and emits an ultra-compact interactive delta between consecutive snapshots (or offline via `diff` / `show`), returning `{ kind: "unchanged" }` when DOM state is unchanged. JSON output includes `runId` when a run is saved (ready for `show`/`clean`). |
| `--max-output` | `<n>` | `12000` | Limits the serialized character prefix; continuation hint and boundary framing are extra. Truncated JSON emits a valid envelope ({ truncated: true, preview }); use narrow queries with `--no-max-output` or saved JSON. |
| `--no-max-output` | boolean | `false` | Disables stdout serialization truncation (default cap: `12000` characters). Does not remove summary sampling or collection limits and does not enable `--full`. |
| `--content-boundaries` | boolean | `false` | Adds textual CSPRNG nonce boundaries around untrusted output (not raw JSON). Framing does not make page content trusted. |
| `--focus` | `<slice>` | `null` | Emits a focused slice directly to stdout. Allowed: `issues`, `forms`, `dom`, `network`, `perf`, `console`, `storage`, `interactive`, `session`. |
| `--no-console` | boolean | `false` | Disables console log and runtime exception capture and retention. |
| `--console-filter` | `<pattern>` | `null` | Filters console entries by case-insensitive substring or `/regex/flags` pattern (e.g. `'[AGENT_DEBUG_TAG]'` or `/\/api\/error/i`). Works live with `--focus console` and offline via `show`. |
| `--network-filter` | `<pattern>` | `null` | Filters network requests, failures, and slowest entries by case-insensitive URL substring or `/regex/flags` pattern. Works live with `--focus network` and offline via `show`. |
| `--console-level` | `<levels>` | `all` | Filters console entries by comma-separated levels: `error,warn,info,log,debug,all`. Works live and offline via `show`. |
| `--full` | boolean | `false` | Emits complete comprehensive JSON report to stdout. *(Not recommended for AI agent contexts).* |
| `--summary-only` | boolean | `true` (default) | Explicit alias for standard compact `minimalSummary` JSON. |
| `--assert` | `<rule>` | `[]` | **Repeatable** (inspect-only). Evaluates single-run verdict rules (`no-horizontal-overflow`, `no-uncaught-errors`, `no-network-failures`, `no-navigation-divergence`), including per-viewport checks under `--matrix`, returning concise verdicts (`assertions.ok`) and exit `1` on failure (`report.ok` remains `true` when inspection itself completed). |
| `--format` | `json \| text` | `json` | Formats stdout output as JSON or clean plain human-readable text. |
| `--pretty` | boolean | `false` | Indents stdout JSON with 2 spaces for human legibility. |
| `--out` | `<path>` | `null` | Writes the full selected JSON report subject to redaction; refuses overwrite unless `--overwrite` is passed. Rejected with `--private`/`--incognito`. |
| `--allow-outside-cwd`| boolean | `false` | Permits `--out` or `--screenshot` paths outside the current working directory. |
| `--overwrite` | boolean | `false` | Opt-in overwrite for existing `--out` or `--screenshot` file targets (default refuses to overwrite). |
| `--screenshot` | `<path>` | `null` | Copies the initial viewport screenshot to a file path (`.png`, `.jpg`, `.jpeg`, `.webp`) or directory (existing dir or trailing `/` / `\`, auto-created inside path bounds as `<dir>/<run-id>.<fmt>`). Extensionless non-directory paths exit `2`; rejected with `--private`/`--incognito`, even with `--allow-outside-cwd`. |
| `--full-page` | boolean | `false` | Captures complete scrollable document height instead of viewport bounds. |
| `--screenshot-format`| `png \| jpeg \| webp`| `png` | Image format for screenshot capture. |
| `--screenshot-quality`| `<0-100>` | `90` | Image compression quality for `jpeg` and `webp`. |
| `--hide-scrollbars`| boolean | `false` | Passes Chromium browser launch flag `--hide-scrollbars` to omit window scrollbars. |
| `--include`, `--only` | `<sections>` | `null` | Comma-separated report sections to retain in full report (`--only` is an alias). |
| `--exclude`, `--skip` | `<sections>` | `null` | Comma-separated report sections to strip from full report (`--skip` is an alias). |
| `--quiet` | boolean | `false` | Suppresses informational status output on stderr. |

### I. Data Privacy & Redaction Modes

| Flag | Argument | Default | Description |
| :--- | :--- | :--- | :--- |
| `--private`, `--incognito` | boolean | `false` | New empty disposable browser profile/context and in-memory output. Temporary namespace: OS-temp `.agentsEye/private/<id>/artifacts/`. No saved JSON/DOM or automatic screenshots; rejects `--out`/`--screenshot` even with `--allow-outside-cwd`; reports are not queryable after exit. |
| `--storage` | boolean | `false` | Opts into `localStorage` and `sessionStorage` values (subject to redaction). Default reports retain keys, counts and lengths with values masked. |
| `--cookies` | boolean | `false` | Opt-in retention of cookie names and values (subject to redaction). |
| `--session-diagnostics` | boolean | `false` | Surfaces compact `session` profile/lifecycle/persistence diagnostics and target-origin cookie metadata (never values) in `minimalSummary`. Always persisted in `report.json` and queryable via `--focus session` or `show <run-id> session`. |
| `--redact` | `sensitive \| all \| none` | `sensitive` | Configures credential and PII sanitization across stdout, reports, and disk artifacts. |
| `--sanitize-injections` | `neutralize \| warn \| none` | `neutralize` | Indirect Prompt Injection defense mode (`neutralize`: neutralizes LLM control tokens/delimiters and audits injection lures; `warn`: logs findings without neutralizing text; `none`: disables prompt injection sanitization). |
| `--no-sanitize-injections` | boolean | `false` | Disables prompt injection sanitization (unsafe). |

Private success/error/catchable-signal cleanup removes owned temporary artifacts and disposable browser state on a best-effort basis. Forced exits, crashes, power loss and file locks can leave data. Deletion is not secure erasure; stdout, agent transcripts and backups cannot be retracted. Neither `--temp` nor `--ephemeral` guarantees private browser/profile state.

---

## 4. Output Slices (`--focus <slice>`)

When you need deeper details on a specific subsystem without context window blowout, use `--focus`:

| Focus Slice | Included Fields | Best Used For |
| :--- | :--- | :--- |
| **`issues`** | Detected issue list, `layout` (`page.metrics` with `horizontalOverflow`, `overflowElements`), `scrollLock` (`trapRisk`), console error entries, CLS score (`shifts`). | Diagnosing responsive breakage, horizontal scrollbars, tap target sizes, and contrast failures. |
| **`forms`** | Form elements (`input`, `select`, `textarea`), input types, names, `autocomplete` attributes, validation states, text-entry inputs with `font-size < 16px`, `<input type="submit\|reset">` controls (`<button type="submit">` elements are indexed in `interactive`). | Debugging form validation, iOS auto-zoom bugs, missing form names or labels. |
| **`dom`** | Compact DOM tree structure (or compacted selector subtree when `--selector` is set without `--full`), computed CSS layout properties, element selectors, and tree depth stats. | Inspecting rendered DOM hierarchy, CSS class structures, and component boundaries. |
| **`network`** | Request count, HTTP status breakdown, failed requests (4xx/5xx/CORS/aborts), top 10 slowest endpoints (`slowest`), and optional `requests` array (omitted with `--compact`). | Investigating API failures, hanging requests, slow backend services, and asset sizes. |
| **`perf`** | Core Web Vitals (LCP, CLS, FCP, FID, INP), timing milestones (navigation, paint timings), DOM node count. | Auditing frontend performance regressions and layout stability. |
| **`console`** | Console entries matching optional `--console-filter` and `--console-level`, console error/warn/log counts. | Targeted log-driven agent debugging, inspecting injected debug tags, and filtering out framework noise. |
| **`storage`** | Keys, counts, and lengths from `localStorage` and `sessionStorage` by default; masked by default; redacted values when opted in with `--storage` or live `--focus storage` (including offline `show <id> storage`). | Inspecting client-side session state, auth tokens, cached filters, and storage quota bugs. |
| **`interactive`** | Interactive collection (`count`, `items`, `truncated`), including semantic refs, names, roles, control state, links, rectangles, and CSS paths; `interactive.tree` is added inside `interactive` when `--compact` is set (depth-limited via `--depth`). | Finding `@eN` targets and inspecting controls without performing interactions. |
| **`session`** | `profileId`, `profileDirectory` (`null` in `--private`), `browserMode`, `lifecycle` (`reused` \| `launched`), `devToolsEndpointPresent`, `lockState`, `persistence` (`status`, `cookieStoreOnDisk`, `note`), and target-origin cookie metadata (never values). | Diagnosing managed/personal login reuse, lock contention, or missing cookie persistence. |

---

## 5. Offline Inspection & Dotted-Path Queries (`show`)

Use `runs` to discover the fixed user storage location and exact IDs. New reports live in `profiles/<profileId>/sessions/<id>/`, separate from managed `profiles/<profileId>/browser/`, keeping a rolling cap of up to 32 recent sessions per storage base across profiles (override with `AGENTSEYE_MAX_SESSIONS`). `show`/`diff` find them by exact ID across projects, including retained per-profile OS-temp sessions. IDs contain time, a host-only label and 12 random hex characters, not page title or URL path/query secrets.

Legacy workspace reports remain in place and are found from their original workspace, alongside legacy OS-temp reports: no migration or retrospective deletion. Duplicate legacy IDs read the first match; targeted `clean` removes matching report leaves in searched roots, never browser profiles. See the [retention guide](browser-profiles-and-retention.md).

```bash
# Find exact IDs, then display a past run
node agentsEye.mjs runs --format text
node agentsEye.mjs show <run-id>

# Inspect specific focus slice
node agentsEye.mjs show <run-id> issues
node agentsEye.mjs show <run-id> network
node agentsEye.mjs show <run-id> console --console-filter '[AGENT_DEBUG_TAG]'

# Query surgical dotted property paths
node agentsEye.mjs show <run-id> page.metrics.overflowElements
node agentsEye.mjs show <run-id> page.scrollLock
node agentsEye.mjs show <run-id> network.failures
node agentsEye.mjs show <run-id> errors.uncaught
node agentsEye.mjs show <run-id> performance.page.webVitals
```

---

## 6. Exit Codes & Agent Decision Table

`agentsEye` utilizes standardized POSIX-compliant exit codes:

```mermaid
flowchart TD
    A["CLI Execution Finished"] --> B{"Process Exit Code"}
    B -- "0" --> C["Success: Parse minimalSummary JSON<br/>Check layout.horizontalOverflow, issues, errors"]
    B -- "1" --> D["Runtime Error (InspectorError): DNS failure, timeout, or browser failure<br/>Check stdout diagnostic and stderr"]
    B -- "2" --> E["Usage / Preflight Error (UsageError): Invalid input or SSRF rejection<br/>Check arguments and target URL"]
    B -- "130" --> F["Interrupted: SIGINT (Ctrl+C)"]
    B -- "143" --> G["Terminated: SIGTERM"]
```

| Exit Code | Classification | Cause & Handling |
| :---: | :--- | :--- |
| **`0`** | **Success** | The inspection ran to completion. **Important**: Detected layout issues (`horizontal-document-overflow`), console errors, or network 404s are recorded as structured data inside the JSON output; they do *not* trigger a non-zero exit code. |
| **`1`** | **Runtime Failure** | `InspectorError`: DNS lookup failure, timeout, or no valid DNS addresses (`DNS_LOOKUP_FAILED` / `DNS_TIMEOUT`), even during preflight before browser launch; unreachable target, navigation timeout, probe failure, Chromium crash, or a failing `--assert` verdict (where `assertions.ok` is `false` and exit code is `1` even though `report.ok` stays `true`). In JSON mode, diagnostic JSON is written to stdout; stderr contains a plain error message on runtime errors. |
| **`2`** | **Usage & Preflight Error** | `UsageError`: Invalid flags, malformed or missing target URL, unsupported focus slice, or preflight policy rejection (SSRF/metadata/DNS, storage-in-git, symlinked paths). Stderr contains a plain error message; post-parse/preflight rejection also emits JSON on stdout (`error.code`: `USAGE_ERROR`, `SSRF_BLOCKED`, `STORAGE_IN_GIT`, `STORAGE_SYMLINK`, or `PATH_GUARD`). |
| **`130`** | **SIGINT** | Interrupted by user/orchestrator (`Ctrl+C`). Attempts ownership-scoped cleanup and managed lock release; personal/attached browsers and persistent profiles remain. |
| **`143`** | **SIGTERM** | Catchable termination attempts the same best-effort cleanup, including owned private artifacts/profile. Forced termination cannot guarantee cleanup. |
