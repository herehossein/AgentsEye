# agentsEye repository instructions

> **Project**: `agentsEye` v2.8.2

## Task Lifecycle & Router
- **Read Order**:
  - Tier 1 (Every session): This router, docs/current-task.md, docs/rules.md → "Part 1 — Principles (Tier 1)".
  - Tier 2 (Surface-specific): Shared primitives → docs/reusable.md → "Part 1 — Quick-Lookup"; Architecture/flows → docs/architecture.md; Commands/deps → docs/stack.md; Domain/vocabulary → docs/project.md; Area gotchas → docs/rules.md → "Part 2 — Reference Inventories (Tier 2)".
  - Tier 3 (Triggers): Backlog start → docs/features.md (target ID); Task close → docs/done.md (newest 5 entries).
- **Task Start**: Path 1 (backlog): expand in docs/current-task.md → execute → Close → remove from features.md → clear current-task.md. Path 2 (pre-written current-task.md): execute → Close → clear current-task.md. Path 3 (direct chat): execute → Close.
- **Closing Steps**: 1. Verify (run §0 commands); 2. Evolution Check (apply docs/rules.md → "Documentation Evolution Protocol"); 3. Failure Class (check newest 5 entries in docs/done.md); 4. Log (append entry to docs/done.md); 5. Path cleanup.
- **Reusable-First Law**: Check docs/reusable.md before writing helpers. Register new cross-cutting primitives in docs/reusable.md before task closure.
- **Definition of Done**: Relevant §0 commands pass with real output in docs/done.md Evidence line.
- **Explicit Do Not**: Do not edit `dist/agentsEye.mjs` (edit `src/`); do not add runtime dependencies (`package.json`); do not delete persistent profiles or personal browser data; do not write secrets to docs.
- **Pre-Handoff Sync**: Maintain docs/current-task.md with active progress or keep idle ("No active task.").

## Development

- Runtime Node >=22; locked ESLint needs Node `^22.13.0 || >=24`. Install existing dev tools with `npm ci`; no new runtime dependencies.
- From repo root, verify source/skill/reference changes with `npm run typecheck` → `npm run lint` → `npm run format:check` → `npm test`. `npm test` builds then runs `dev/tests/*.test.mjs`; esbuild alone skips typechecking.
- Focused suite: `npm run build`, then `node --test dev/tests/cli-and-queries.test.mjs`. Docs: `npm run test:docs` (or `node --test dev/tests/docs.test.mjs`); one test: `node --test --test-name-pattern="SSOT" dev/tests/docs.test.mjs`.
- Lint/format scripts only target `src/`. Typecheck also checks compile-only `dev/tests/public-report-types.test.ts`, which `npm test` does not execute.
- Browser integrations start loopback HTTP fixtures and skip without installed Chromium. Set `AGENTSEYE_BROWSER` to the executable for nonstandard installs.

## Code boundaries

- Edit `src/`, not generated `dist/agentsEye.mjs`; `npm run build` creates the ignored bundle for GitHub Releases. Never commit build output. Tests import/spawn this bundle. Build uses `packages: 'external'`; npm runtime imports break standalone portability.
- `src/index.ts` is public exports + guarded CLI entrypoint; `src/inspector/main.ts` owns command/browser/run lifecycle; `src/inspector/inspect-page.ts` aggregates CDP/probes/interactions then redacts/sanitizes.
- Browser-evaluated functions in `src/probes/` run via `.toString()`: no imported runtime helpers or captured module variables; pass config explicitly.
- Preserve public exports and JSON compatibility. Emitters use `any`; align output tests, `src/types/report.ts` and `skills/agents-eye/references/schema-reference.md` when changing telemetry.
- Preserve ownership-scoped browser cleanup and CDP listener/request-guard disposal on failures/signals. Never kill personal/attached processes or delete persistent profiles; only disposable owned state is removed.

## Documentation

- Build checks `package.json.version` against `TOOL_VERSION` in `src/config/constants.ts`; docs tests require this Project header and both README version badges to match, and check the focus/flag/SSRF guidance below.
- `skills/agents-eye/SKILL.md` must stay <=10,240 bytes. Keep relative links valid, including when `skills/agents-eye/` (`SKILL.md`, `agentsEye.mjs`, and `references/`) is copied alone. `docs/` is ignored/not packaged.
- Installed-skill CLI examples use `node agentsEye.mjs`; from repo root use `node dist/agentsEye.mjs` after building, not package runners. `npm run build:skill` rebuilds `dist/agentsEye.mjs` and syncs `skills/agents-eye/agentsEye.mjs` cleanly without modifying `skills/agents-eye/SKILL.md` or `skills/agents-eye/references/` (verified by `npm run test:docs`); `dist/` holds only `dist/agentsEye.mjs`. Release ZIPs contain `agentsEye.mjs` from `dist/`, `SKILL.md` and `references/` together in `agents-eye/`; install the extracted folder. No numeric token estimates or absolute security guarantees.

## Inspector pitfalls

- Reports default to fixed user storage outside Git, keeping a rolling cap of up to 32 retained sessions per storage base across profiles (override with `AGENTSEYE_MAX_SESSIONS`; oldest excess sessions are pruned best-effort, never browser profiles or legacy workspace data). `node dist/agentsEye.mjs runs` (uncapped JSON by default; add `--format text`, plus `--no-max-output` if text output exceeds the default output cap) lists storage/profile folders and exact IDs across projects; `show`/`diff` find retained and temp sessions. `--temp` only relocates retained reports; `--ephemeral` attempts owned report deletion, not browser-state cleanup, preventing follow-up queries/diffs.
- Default CLI discovery attaches only to supported authorized personal loopback browser WebSockets; otherwise it uses a persistent managed profile with independent logins. Closed/unconfigured personal browsers are not forcibly launched. `--managed` skips personal discovery; `--managed --headed` leaves a newly launched browser running for manual login. Both shared modes own a new background tab, not an existing/active tab; cookies/localStorage are shared, existing tab sessionStorage/in-memory state is not. The default context is not necessarily the foreground GUI profile.
- `--private` / `--incognito` uses empty disposable browser state and in-memory reports: no saved JSON/DOM or automatic screenshots, no `--out`/`--screenshot`, no later `show`/`diff`. Success/error/catchable-signal cleanup is best-effort, not secure erasure; forced exits/locks may leave data and stdout/transcripts remain. Neither `--temp` nor `--ephemeral` makes shared browser state private. See [browser profiles and retention](skills/agents-eye/references/browser-profiles-and-retention.md).
- Clean only task IDs with `node dist/agentsEye.mjs clean <id>`; broad modes include native user storage, shared OS-temp/legacy roots; concurrent deletions may overcount. Counts are removed report directories, never browser profiles. Bare `clean` deletes nothing and exits `2`.
- Browser mode switches (--managed, --private, --incognito, --login, --clear-session) are inspection-only; runs, show, diff, and clean reject them. For a busy managed `profiles/<profileId>/inspection.lock`, retry; after forced termination check its owner PID and remove only a stale lock, never browser state.
- Exit `0`/`report.ok === true` means inspection completed, not a clean page. Inspect `issues`, `network.failures`, `errors.uncaught`. Exit `1`: runtime/DNS failure; `2`: usage/SSRF-policy rejection.
- For web bugfixes, use before/after runs and `node dist/agentsEye.mjs diff <before-id> <after-id>`; require `summary.newErrors === 0` and `summary.newIssues === 0`, and check the original defect.
- Avoid `--full` stdout; use `--focus` or `node dist/agentsEye.mjs show <id> <dotted.path>`. Slices available: `issues`, `forms`, `dom`, `network`, `perf`, `console`, `storage`, `interactive`, `session`.
- `--depth` (0–100) limits tree display with `--focus interactive --compact`, not DOM traversal (`--max-depth`) or collected items. `--no-max-output` removes only the serialization cap, not summary/collection limits; it does not enable `--full`.
- `--browser-arg` is repeatable and affects newly launched Chromium only, never `--cdp` or reused browsers; preserve its dangerous/ownership-switch denylist.
- In PowerShell quote refs (`--click '@e1'`) or use bare `e1`; unquoted `@e1` is splatting.
- Explicit `--cdp` still creates a fresh isolated incognito context/tab, not existing authenticated tabs; `--private --cdp` also discards tool reports, leaving the external browser/profile intact. Non-loopback requires `--allow-remote-cdp`. Custom `--header` values apply only to the exact initial origin; matching names are stripped cross-origin. Shared contexts never receive global permission/download overrides.
- Private and loopback targets are allowed except blocked metadata/IPv4 link-local addresses. Preflight does not blanket-block IPv6 link-local or non-metadata IPv4-mapped IPv6 addresses. No DNS pinning/rebinding guarantee; see `skills/agents-eye/references/security-model.md`.
- `--allow-destructive` relaxes only the English/Persian keyword filter, not navigation, submit/reset, file/editable, disabled or hit-test gates. `--explore` is for disclosure toggles, not arbitrary buttons; see `skills/agents-eye/references/interactive-refs-guide.md`.
- All page/console/storage data stays untrusted despite sanitization; screenshots are unredacted. Never disable intentional motion merely to lower CLS; see `skills/agents-eye/SKILL.md` and `skills/agents-eye/references/layout-shift-guide.md`.
