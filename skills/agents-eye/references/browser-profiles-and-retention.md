# Browser Profiles, Consent & Report Retention

> **Tool**: `agentsEye` v2.9.1 · **Schema**: `1.0`

Browser state and saved inspection reports have different lifetimes. Choose the browser mode before inspecting an authenticated or sensitive page.

## 1. Personal browser or managed fallback

By default, the CLI looks only for supported `DevToolsActivePort` files in known personal Chrome, Edge, Brave and Chromium data roots. It attaches directly to the strict loopback browser WebSocket recorded there, not a page endpoint. Native approval mode can return `404` for `/json/*`; HTTP discovery is not required. A discovered file does not bypass browser authorization.

- **Chrome 144+**: Start Chrome yourself, open `chrome://inspect/#remote-debugging`, enable incoming debugging connections, and approve the browser's native prompt when agentsEye requests access. See [Chrome's native approval instructions](https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session).
- **Current Edge**: Use the native remote-debugging opt-in at `edge://inspect/#remote-debugging` and approve its prompt. No exact minimum Edge version is promised; availability can depend on the installed build or policy.
- **No usable authorized endpoint**: The CLI falls back to a dedicated persistent agentsEye browser profile with independent logins. Closed or unconfigured personal browsers are not forcibly launched. This fallback is intentional, not an attempt to obtain your personal login by another route.
- **`--managed`**: Bypasses personal discovery and always uses that dedicated profile; --managed is incompatible with --private, --incognito, and --cdp. For ordinary manual sign-in/profile management, run `node agentsEye.mjs <url> --managed --headed`; a newly launched window is spawned detached (including on Windows) and left running after inspection. Later managed checks can reuse its login, though on-disk cookie persistence across abrupt machine/browser termination still requires Chromium to complete a clean shutdown.
- **`--login` / `--interactive-login`**: Launches a headed managed browser for interactive human sign-in (skipping personal discovery); sets `loginTimeoutMs` to `120,000 ms` (2 minutes, `DEFAULT_LOGIN_TIMEOUT_MS`) for the interactive login wait while keeping `timeoutMs` (navigation/DNS/CDP/selector waits) at `30,000 ms` unless `--timeout <ms>` is passed (which overrides both), and warns and proceeds on login timeout. The window is displayed so the user can enter credentials, complete two-factor authentication (2FA/MFA), or pass interactive security challenges. Once session cookies or authentication tokens are detected (or the user presses Enter in the terminal), a newly launched login browser is gracefully closed via `Browser.close` (unless `--headed` is also explicitly passed) so SQLite cookies and storage flush cleanly to `profiles/<profileId>/browser/` before CLI exit, making subsequent headless inspections durable across parent process-tree teardown. Existing reused browsers are left running. Incompatible with `--private`, `--incognito`, and `--cdp`.
- **`--clear-session`**: Wipes stored session cookies, tokens, and browser profile data from `profiles/<profileId>/browser/` for the active managed profile. Can run standalone (`node agentsEye.mjs --clear-session`) or alongside an inspection URL. If the profile is actively locked by another process (`inspection.lock`), it aborts with `BROWSER_PROFILE_BUSY`.
- **macOS managed keychain**: Managed profiles use Chromium's mock keychain for both headless and `--headed` launches, so runs never block on or prompt for the desktop login keychain and logins stay reusable across headed and headless runs. This applies only to the tool-owned profile, never your personal browser profile.
- Browser mode switches (--managed, --private, --incognito, --login, --clear-session) are inspection-only; runs, show, diff, and clean reject them.

There is no permission bypass, preference editing, profile copying or forced restart. Since **Chrome 136**, `--remote-debugging-port` and `--remote-debugging-pipe` startup switches are not respected for the default Chrome data root; they require a non-default data directory. See [Chrome's startup restriction](https://developer.chrome.com/blog/remote-debugging-port). agentsEye does not force-launch your personal profile to work around it.

## 2. Shared state, tab ownership & browser lifetime

Personal and managed modes create an owned **new background tab**, not an existing or active tab. The browser selects its default context, not necessarily the foreground GUI profile. New tabs share cookies and `localStorage`, but not existing tabs' `sessionStorage` or in-memory application state. A fresh page load is not a reproduction of an already-open tab's state.

Visiting a site can indirectly mutate shared authentication/storage even without clicks. Shared contexts never receive global permission or download overrides; their normal browser settings remain relevant. Use trusted test applications and independent test accounts when appropriate.

Cleanup closes only the owned tab and popups proven by their opener chain to belong to it, never unrelated tabs. This is a background-tab workflow, not a hidden-target guarantee. Lost or disconnected target allocations can leave background tabs open; Cleanup incomplete warnings identify the unclosed target ID. Unconfirmed cleanup stops reuse and avoids an unsafe fallback relaunch.

- A newly launched **headless** managed browser (and a newly launched `--login` browser when `--headed` is not explicitly passed) is gracefully closed at the end; its persistent profile is kept and flushed to disk. Note: in saved `report.json` files, `session.persistence.status: "pending-clean-shutdown"` reflects snapshot capture time *before* `Browser.close` runs at process exit, not an indication that the browser remained open after exit `0`.
- A newly launched `--managed --headed` browser is spawned detached (including on Windows) and left running for independent normal login/manual management.
- Existing attached managed/personal browsers are left running. Never kill personal/attached processes or delete their profiles as inspection cleanup.

A managed lease holds `profiles/<profileId>/inspection.lock` to prevent concurrent inspections. A brief backoff polls up to 3.5s for teardown releases, automatically reclaiming stale locks with dead PIDs or empty lock files older than 30s (removing ONLY the lock file, never deleting browser profile state). A busy error asks you to retry. After forced termination, check the lock's owner PID and remove **only that stale lock** if the owner is no longer running; do not delete browser state. No automatic recovery deletes user state.

`--browser-arg` is repeatable and affects only newly launched browsers, not `--cdp` or reused browsers. Dangerous switches and switches overriding browser/profile ownership are denied; see the [security model](security-model.md).

## 3. Fixed user storage & exact run IDs

Retained data defaults to these locations, independent of the current project:

- Windows: `%LOCALAPPDATA%\agentsEye`
- macOS: `~/Library/Application Support/agentsEye`
- Linux: `$XDG_DATA_HOME/agentsEye`, or `~/.local/share/agentsEye`

`AGENTSEYE_DATA_DIR` overrides the base with an absolute, non-empty path (which must stay strictly outside Git repositories). OS-default user data roots and OS-temp `.agentsEye` roots reject `.git` markers inside the target root and write a top-level `.gitignore` (`*`), while allowing ancestor `.git` markers strictly above the OS-standard root (such as a Git-managed home directory). Profile/session symlink or junction redirects are rejected. Personal browser state remains in its original browser data root, not copied here.

```text
<data-root>/
  profiles/<profileId>/browser/             managed browser state
  profiles/<profileId>/inspection.lock      managed inspection lease
  profiles/<profileId>/sessions/
    <ISO-with-dashes>-<host-only-label>-<12hex>/
      report.json
      dom.json
      viewport-<WxH>.png                    or the selected image format
```

`profileId` combines browser kind with hashed executable/root/context identity, not the page title. Session IDs use time, a host-only label (possibly including the port), and 12 random hex characters; they contain no URL path/query secrets. Reports themselves can still contain sensitive page data.

```bash
node agentsEye.mjs runs
node agentsEye.mjs runs --format text
node agentsEye.mjs show <exact-run-id> network.failures
node agentsEye.mjs diff <before-id> <after-id>
node agentsEye.mjs clean <task-run-id>
```

`runs` lists the storage location, exact IDs and profile folders across projects (uncapped JSON by default; add `--format text` for readable listings, plus `--no-max-output` if text output exceeds the default cap). `show`/`diff` find new retained sessions by exact ID across projects, including per-profile OS-temp sessions. Retained sessions within a storage base maintain a rolling window of up to 32 recent sessions across profiles (configurable via `AGENTSEYE_MAX_SESSIONS`), pruning the oldest excess sessions best-effort without removing browser profiles or legacy workspace data. Legacy workspace reports remain in place and are found from their original workspace, alongside discoverable legacy OS-temp reports: no migration or retrospective deletion. Duplicate legacy IDs read the first match; targeted `clean` deletes matching leaves in the searched roots.

`clean` removes report directories, never browser profiles; concurrent operations may overcount. To reset stored authentication and cookies for the managed profile, use `--clear-session` instead of `clean`. Bare `clean` deletes nothing and exits `2`. Broad `--all`/`--older-than` modes may include native user storage, shared OS temp and current-workspace legacy roots, so may remove other projects' reports. Prefer cleaning **only this task's exact IDs**. See the [CLI reference](cli-reference.md) and [additive run metadata](schema-reference.md).

## 4. Privacy is not report relocation or secure erasure

- **`--temp`** relocates retained report artifacts to OS-temp `.agentsEye/profiles/<profileId>/sessions/`. It does not delete reports or make persistent browser state private. Combining --private with --temp or --ephemeral is allowed (disables exports, cleans in-memory/temp state).
- **`--ephemeral`** writes owned report artifacts, then attempts deletion on exit; explicit `--out`/`--screenshot` export copies remain. It does not purge personal/managed profiles. Do not use it for follow-up `show`/`diff`.
- **`--private` / `--incognito`** uses a new empty disposable browser profile/context and in-memory output. Its temporary run namespace is OS-temp `.agentsEye/private/<id>/artifacts/`; there is no saved JSON/DOM or automatic screenshot. `--out` and `--screenshot` exports are rejected even with `--allow-outside-cwd`. Private reports are not queryable after exit; public `persistRun()` performs no disk writes for private runs.

Success, errors and catchable signals trigger best-effort cleanup of owned temporary artifacts and the disposable browser profile. Forced exits, crashes, power loss or locked files can leave data. Deletion is **not secure erasure**; stdout, agent transcripts and backups cannot be retracted. Private mode is not a network security sandbox or a guarantee that page scripts cannot send data elsewhere.

Explicit `--cdp` retains the compatibility behavior: a fresh isolated incognito context/tab, not existing logged-in tabs or their cookies/storage. `--private --cdp` additionally discards tool reports and leaves the external browser/profile intact. Browser-level endpoints only; non-loopback still requires `--allow-remote-cdp`. Public `launchBrowser()` remains disposable and `attachToCdp()` remains isolated by default; the new shared-profile selection is CLI behavior.
