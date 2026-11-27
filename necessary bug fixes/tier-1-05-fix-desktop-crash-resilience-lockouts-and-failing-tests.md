# Tier 1 — Spec 05: Fix Desktop Crash Resilience, Rust Lockouts, Broken Scripts & 37 Failing Tests (P-05, P-08)

- **Tier / Priority:** Tier 1 — P1 (High Production-Readiness Blocker)
- **Category:** Production Readiness / Desktop Resilience, Operational Recovery & CI Hygiene
- **Findings Covered:** P-05, P-08
- **Affected Files:**
  - `desktop/src/main.tsx` (lines 16–22), `desktop/src/useConnection.ts` (lines 87–92, 172–183), `desktop/src/types.ts` (lines 50–60), `desktop/src/startup-navigation.ts` (lines 10–30)
  - `desktop/src-tauri/src/environments.rs` (lines 170–194), `environment_restart.rs` (lines 16–62), `server_setup.rs` (lines 261–296, 493, 620–693, 750–766, 1019), `server_restart_journal.rs` (lines 153–243)
  - `desktop/src-tauri/src/server_reboot.rs` (lines 165–184, 211–216, 321), `server_reboot_state.rs` (lines 134–150, 271–276)
  - `desktop/src-tauri/src/server_update.rs` (lines 202, 284–465), `server_install.rs` (lines 258–324, 424–460, 608), `server_restart.rs` (lines 14–16, 825–835), `server_restart_recovery.rs`
  - `scripts/qualify-setup-restart.py` (lines 33, 35, 77)
  - Failing server & desktop test suites (13 server failures + 24 desktop failures)

---

## Overview

This specification addresses two major production-readiness gaps in the desktop app and test suite:

1. **P-05 (React White-Screen & Crash-on-Launch Loop):** Zero React Error Boundaries and unvalidated wire payloads let a single malformed server record permanently crash the desktop UI into a blank transparent window.
2. **P-08 (Rust Core Lockouts, Unreaped Workers & 37 Failing Tests):** Six Rust desktop persistence/locking bugs that permanently brick first launch, server reboot, server updates, SSH tunnels, or reset journals — plus repairing all **13 failing server tests** and **24 failing desktop tests**.

---

## 1. P-05: React Error Boundaries & Runtime Payload Validation

### How the Current Code Works

- `desktop/src/main.tsx:16-22` mounts `<App />` directly with **no React Error Boundary** anywhere in the component tree (root, workspace pane, browser viewer, or settings).
- `desktop/src/useConnection.ts:87-92, 172-183` and `desktop/src/types.ts:50-60` blindly cast `snapshot.records`, `frame.records`, `frame.live`, and `events` as `ServerRecord[]` via TypeScript `as` assertions without runtime shape checking (e.g., `typeof row?.kind === 'string' && typeof row?.id === 'string' && row?.data && typeof row.data === 'object'`).
- `desktop/src/startup-navigation.ts:10-30` restores the last viewed task on launch (`startupPage: 'last'`).

### Why This Is a Production Blocker

If any server record has a missing `data` object, null `records` array, or unexpected schema (e.g., during version skew between desktop and server), a single render exception unmounts the entire React tree into an **unrecoverable blank/transparent macOS window**. Because `startupPage: 'last'` reloads the exact same task on every restart, the user is trapped in a permanent crash-on-launch loop with no way to switch servers or open Settings.

### What Needs to Be Tightened

1. **Add hierarchical React Error Boundaries (`desktop/src/ErrorBoundary.tsx`):**
   - **Root boundary** in `main.tsx` displaying an actionable recovery screen with: (a) "Reload View", (b) "Open Safe Start (Home)" (clearing `last` startup target), (c) "Switch Server", and (d) sanitized error summary.
   - **Pane-level boundaries** around `TaskView`, `BrowserViewer`, `TerminalPane`, and `SettingsWorkspace` so a crash in one view never kills the sidebar or navigation chrome.
2. **Runtime boundary validation (`desktop/src/types.ts`, `desktop/src/useConnection.ts`):**
   - Implement a lightweight `isServerRecord(value: unknown): value is ServerRecord` type guard checking non-null object, string `kind`, string `id`, numeric `revision`, and plain-object `data`.
   - Filter/validate incoming `snapshot.records`, `frame.records`, `frame.live`, and SSE `events` in `useConnection.ts`, logging a bounded warning if malformed records are dropped rather than crashing the render tree.
3. **Crash-loop circuit breaker in `startup-navigation.ts`:**
   - Record a `sessionStorage` timestamp before restoring `startupPage: 'last'`; if the app crashes twice within 10 seconds on the same target, automatically fall back to the home view on next launch.

---

## 2. P-08 (Part A): Rust Desktop Core Permanent Lockouts & State Corruption

### 2.1 First-Launch Crash Permanently Bricks Startup
- **Current code:** `environments.rs:170-194`, `environment_restart.rs:16-62`, `server_setup.rs:261-296`, `server_restart_journal.rs:153-165` create the app state directory (`durable_directory`) and then check `dir.exists()` vs file presence in a way that fails startup permanently if the first launch crashed between creating the directory and completing the first `private_write`.
- **Fix:** Treat an empty state directory (or one containing only `*.tmp` atomic-write remnants) as an uninitialized store on boot; cleanly delete orphaned `*.tmp` files and initialize defaults rather than failing `Registry::load()` / `Setup::new()`.

### 2.2 `server_reboot.rs`: Permanent `HOST_BUSY` Lockout & Premature Guard Marker
- **Current code (`server_reboot.rs:165-184, 211-216, 321`, `server_reboot_state.rs:134-150, 271-276`):**
  - The remote reboot script echoes `OUTPOST-REBOOT-GUARD-OK` **before** `sudo` authenticates.
  - If the user mistypes their `sudo` password, SSH fails before the reboot executes, or the host takes >180s to return, `host.active` stays persisted as locked (`HOST_BUSY`) with **no recovery/expiry path** — permanently preventing future reboots or updates for that server.
- **Fix:**
  - Emit `OUTPOST-REBOOT-GUARD-OK` **inside** the privileged `sudo` command only after authentication succeeds and immediately before `systemctl reboot`.
  - Track reboot phases cleanly (`authenticating` → `rebooting` → `verifying`): clear `host.active` immediately on pre-reboot failure (`authenticating` error / wrong password), and add both a bounded expiry/reconcile check (comparing remote `/proc/sys/kernel/random/boot_id` against the pre-reboot `boot_id`) and an explicit "Verify / Clear Lock" action when a host exceeds 180s.

### 2.3 `Setup::tunnel()` Permanent `running` Leak & `Setup::close()` Orphan Processes
- **Current code (`server_setup.rs:493, 620-693, 750-766, 1019`, `server_install.rs:608`, `server_update.rs:202`):**
  - `Setup::tunnel()` sets `inner.running = true` and resets it manually at the end of an `async fn`. If the caller cancels/drops the future while awaiting, `inner.running` stays **`true` forever**, permanently locking out all setup operations until app restart.
  - `Setup::close()` returns immediately without joining active blocking SSH / `osascript` workers, and 4 call sites pass a throwaway `&AtomicBool::new(false)` cancellation token (`server_setup.rs:493, 1019`, `server_install.rs:608`, `server_update.rs:202`), making those subprocesses uncancellable.
- **Fix:**
  - Wrap `inner.running` in an RAII `RunningGuard` whose `Drop` implementation unconditionally clears `running = false`.
  - Wire every SSH/`osascript` call to the real shared `Arc<AtomicBool>` cancellation flag owned by `Setup`/`Install`/`Update`, and have `close()` signal cancellation + await/reap child subprocesses within a bounded shutdown timeout (`2s` before `kill()`).

### 2.4 `server_restart_journal.rs`: Permanent Bricking Above 8 MiB (~165 Resets)
- **Current code (`server_restart_journal.rs:176-243`):**
  - Completed restart journal entries are appended forever without pruning, and `save()` never enforces the `8 MiB` file limit that `read()` rejects. Once the journal crosses `8 MiB`, `Setup::new()` fails permanently on every app launch.
- **Fix:**
  - Retain only the active/incomplete record plus the most recent **20** completed records (pruning older completed records before `save()`), and enforce `< 8 MiB` inside `save()` (truncating verbose log tails if needed) so `save()` can never write a file `read()` refuses to load.

### 2.5 Unserialized `server_update.rs`, `server_install.rs` TOCTOU & Irreversible Recovery Hold
- **Current code:**
  - `server_update.rs:284-465` does not acquire `setup.activity()` or a per-environment update mutex, allowing concurrent updates/installs/restarts against the same host.
  - `server_install.rs:258-324` (`plan()`) reads state, computes a plan outside the lock, and writes back — clobbering concurrent receipts/holds. `start_install_with()` (`line 424`) persists `"authorizing"` **before** running validation on lines 441–460, leaving a stuck `"authorizing"` record on invalid input.
  - `server_restart.rs:14-16, 825-835` can commit an irreversible recovery hold even if the SSH connection never touched the server, while `server_restart_recovery.rs` is gated behind `#[cfg(test)]` — meaning production users have no recovery command wired up!
- **Fix:**
  - Acquire a shared per-host activity lock across `server_update`, `server_install`, `server_restart`, and `server_reboot`.
  - Validate all inputs in `start_install_with()` **before** persisting `"authorizing"`, and perform `plan()` read-modify-write atomically under the state lock.
  - Only commit a recovery hold once the remote mutation phase actually begins, and expose the audited recovery reconciliation path in production builds (not just `#[cfg(test)]`).

---

## 3. P-08 (Part B): Broken Scripts & All 37 Failing Tests (13 Server + 24 Desktop)

### 3.1 Broken Qualification Script (`scripts/qualify-setup-restart.py:33, 35, 77`)
- References deleted files `scripts/repair-outpost2-browser.py` and `server/browser-engine/launch.py`.
- **Fix:** Either update it to reference the current v2 `chrome-x11-v1` engine (`server/browser-engine/daemon.py`) and `outpost-ctl`, or retire it alongside the obsolete `outpost2_*` scripts (coordinated with `tier-4-03`).

### 3.2 All 13 Failing Server Tests + 300-Second Exit Hang

| Test File | Failure Count | Verified Root Cause | Required Fix |
|---|---:|---|---|
| `server/environment/qualify-runtime.test.ts:48` | 1 | Exposed P-01 fail-open symlink bug (`0 !== 1`) on macOS `/var` → `/private/var`. | Fixed automatically by P-01 (`tier-1-01`). |
| `server/pi-adapter/auto-runtime.test.ts:50` | 4 (+ 300s hang) | `defaultTaskMode` changed from `'full_control'` to `'auto'`, so tests omitting explicit `mode: 'full_control'` run in Auto mode. Additionally, `assert.ok(...)` throws inside the fixture HTTP server request handler without closing `res`, leaving Node's `fetch` hanging for 300s! | Explicitly pass `mode: 'full_control'` in Full Control tests (and add dedicated Auto-default test); wrap the mock HTTP handler in `try/catch` that always sends `500` + `res.end()` on assertion failure so tests never hang. |
| `server/policy/migration.test.ts:28` | 5 | Tests expect initial task mode `'full_control'` and fail with `stale_revision` after `defaultTaskMode` flipped to `'auto'`. | Update test setup to create legacy `'full_control'` fixtures explicitly (or test the actual `'auto'` default and explicit `'full_control'` migration paths). |
| `server/tasks/tasks.test.ts:12` | 1 | Asserts default mode is `'full_control'`, actual is `'auto'`. | Update assertion to `'auto'` and add a separate case testing explicit `mode: 'full_control'`. |
| `server/scheduler/scheduler.test.ts:33` | 1 | Asserts default scheduled task mode is `'full_control'`, actual is `'auto'`. | Update assertion to `'auto'` and add an explicit `'full_control'` schedule case. |
| `server/pi-management/child-provider-bootstrap.test.ts:34` | 1 | Compares raw `mkdtempSync` path (`/var/...`) against canonical path (`/private/var/...`) on macOS. | Normalize both expected and actual paths with `realpathSync()` in the test assertion. |

### 3.3 All 24/57 Failing Desktop Tests

| Failure Group | Count | Verified Root Cause | Required Fix |
|---|---:|---|---|
| `test-action-status.ts`, `test-full-control.ts` | 2 | esbuild bundling fails with `Top-level await is currently not supported with the "iife" output format` at `@novnc/novnc/core/util/browser.js:152:30`, because `BrowserViewer.tsx:16` eagerly imports `@novnc/novnc` at module top level. | Lazily import `@novnc/novnc` inside `BrowserViewer.tsx` via `React.lazy` / dynamic `import('@novnc/novnc/lib/rfb')` (also solves the 1.33 MB bundle bloat in `tier-3-03`!), and set esbuild test bundle target to `esm` or split out browser viewer chunk. |
| Mock IPC `server_update_status` unexpected command (`test-server-setup.mjs`, `test-no-topbar.mjs`, `test-workspace-layout.mjs`, `test-response-controls.mjs`, `test-environments.mjs`, `test-connection-administration.mjs`, `test-dialog-consistency.mjs`, `test-focus-treatment.mjs`, `test-providers.mjs`, `test-recovery-investigation.mjs`, `test-scroll-containment.mjs`, `test-server-terminal.mjs`, `test-settings-refinement.mjs`, `test-studio-ui.mjs`, `test-typography.mjs`, `test-ui-consistency.mjs`, etc.) | ~16 | `AutomaticUpdates` provider invokes `server_update_status` Tauri IPC on mount, which the shared Playwright mock IPC harness throws on as an unhandled command. | Register default stub handler for `server_update_status` (returning idle/up-to-date status) in the shared Playwright desktop test harness, while preserving strict failure for genuinely unknown commands. |
| UI selector/contract drift (`test-appearance.mjs`, `test-unified-conversation.mjs`, `test-sidebar.mjs`, `test-workspace-panel.mjs`, `test-workspace-refinement.mjs`, `test-execution-evidence.mjs`) | ~6 | Tests assert outdated copy/DOM structure (missing `Server updates` link, `Schedule control mode` combobox label, composer/palette classes, empty failed tool result rendering). | Inspect each of the 6 failures against intended UI behavior: fix any genuine regression (notably `test-execution-evidence.mjs` empty failed tool result and missing `Server updates` navigation link) and update stale test selectors only where UI intentionally changed. |

---

## 4. Verification & Acceptance Criteria

- [ ] **P-05:** Injecting a malformed `ServerRecord` into SSE/snapshot never white-screens the app; simulating a component throw inside `TaskView` renders the pane Error Boundary with working recovery controls while keeping navigation functional.
- [ ] **P-08 (Rust):** `cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked --no-default-features` passes with new unit tests for:
  - Empty/interrupted first-launch state dir recovery.
  - Failed `sudo` password clearing `host.active` instead of permanent `HOST_BUSY`.
  - Dropped `Setup::tunnel()` future clearing `inner.running` via `RunningGuard`.
  - `server_restart_journal` pruning >20 completed entries and staying well below 8 MiB.
  - `start_install_with` rejecting invalid input without persisting `"authorizing"`.
- [ ] **Server CI green:** `npm run build && npm test` completes with **0 failures** and exits cleanly in `< 30s` (no 300s hang).
- [ ] **Desktop CI green:** `npm --prefix desktop run build && npm --prefix desktop test` completes with **57/57 passing**.
