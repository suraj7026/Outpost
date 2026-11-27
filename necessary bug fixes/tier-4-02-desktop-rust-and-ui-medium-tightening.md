# Tier 4 — Spec 02: Desktop Rust Core, Objective-C & Frontend UI Medium Tightening

- **Tier / Priority:** Tier 4 — P2 (Medium Defense-in-Depth, Correctness & UX Polish)
- **Category:** Security, Reliability & UX Polish (Desktop Rust, Objective-C & React)
- **Affected Files:**
  - **Rust & Obj-C:** `desktop/src-tauri/src/transport.rs` (lines 1021–1025), `environments.rs` (lines 134, 578, 607, 947–985), `oauth_callback.rs` (lines 112–260), `main.rs` (lines 140–146), `server_terminal.rs` (lines 402–420, 503–594, 689–704), `server_lifecycle.rs` (lines 58–243), `server_diagnostic_text.rs` (lines 27–123), `server_setup.rs` (lines 798–880), `desktop/src-tauri/native/window_controls.m` (lines 74–132)
  - **Frontend UI:** `desktop/src/RecoveryInvestigation.tsx` (line 24), `MessageQueueTray.tsx` (lines 66–101), `TaskView.tsx` (lines 113, 205–285, 324, 339–387, 578, 597), `App.tsx` (lines 89–94, 283–317, 424), `SettingsWorkspace.tsx` (lines 28, 36, 72), `ProviderSettings.tsx` (lines 131–181), `RuntimeSettings.tsx` (lines 79–96), `EnvironmentSettings.tsx` (lines 16–75), `server-terminal/controller.ts` (lines 17, 66–74, 139, 175, 224), `useConnection.ts` (lines 152–156, 208–267), `live.ts` (lines 14–32), `WorkspacePanel.tsx` (lines 49, 86, 223, 245–278), `TerminalPane.tsx` (lines 15–24), `AnchorMenu.tsx` (lines 54–104), `Interface.tsx` (line 23), `ActivityGroup.tsx` (lines 18–24), `conversation-detail.tsx` (lines 17–21), `api.ts` (lines 93–110), `artifact-image.ts` (lines 15–45), plus Low hygiene items (`SetupTroubleshooting`, `ExecutionEntry`, `ImageViewer`/`ImagePreview`, `useSidebar`, `ServerInstall`, `Environments`, `main.tsx`).

---

## 1. Desktop Rust & Objective-C Tightening

### 1.1 Bounded Streaming HTTP Reads (`transport.rs:1021-1025`, `environments.rs:578, 607`)
- **Issue:** Uses `response.bytes().await` / `response.text().await` without a streaming byte limit, allowing a misbehaving or malicious server to OOM the desktop process.
- **Fix:** Implement a shared `read_bounded(response, max_bytes)` helper reading via `response.chunk().await` and aborting as soon as accumulated bytes exceed the endpoint limit (e.g., `4 MiB` for JSON/discovery, `64 MiB` for artifact download streamed straight to disk).

### 1.2 Async OAuth Listener, Constant-Time State Check & Clean Exit (`oauth_callback.rs:112-260`, `main.rs:140-146`)
- **Issue:** Blocking `std::net::TcpListener` accept loop with `EINTR` fragility, non-constant-time `state` comparison, and active OAuth listener surviving app exit.
- **Fix:** Replace with `tokio::net::TcpListener` + `tokio::select!` against a `CancellationToken` cancelled on app exit (`main.rs:140-146`), and compare OAuth `state` using `subtle::ConstantTimeEq`.

### 1.3 `server_terminal.rs`: Graceful Exit Preservation, `poll(2)` & FIFO Writes (`lines 402-420, 503-594, 689-704`)
- **Issue:** Sends immediate `SIGKILL` before trying graceful reap (turning clean exit `0` into killed signal), loops with `thread::sleep(10ms)` polling PTY output, and spawns independent write tasks that can reorder keystrokes.
- **Fix:** Close PTY master / send `SIGHUP` + brief reap (`300ms`) before `SIGKILL`; use `libc::poll(2)` with timeout on the PTY fd instead of 10ms sleep; channel stdin writes through a single bounded FIFO `mpsc` writer so keystroke ordering is strictly preserved.

### 1.4 `server_lifecycle.rs` & `environments.rs`: Event-Driven Signaling & Atomic Removal (`server_lifecycle.rs:58-243`, `environments.rs:134, 947-985`)
- **Issue:** Polls state every 1s instead of waking via `Notify`; tracks worker liveness with a manual `AtomicBool` instead of `JoinHandle::is_finished()`; classifies errors via brittle string matching; `Registry::remove` leaves stale `lifecycle`, `registration`, and `recovering` map entries behind.
- **Fix:** Replace 1s sleep loops with `tokio::sync::Notify`; check `handle.is_finished()`; use typed error enums; atomically clear `lifecycle`, `registration`, `recovering`, and active terminals inside `Registry::remove`.

### 1.5 Objective-C FFI Guards (`desktop/src-tauri/native/window_controls.m:74-132`)
- **Issue:** Missing `NULL` pointer checks, missing `[NSThread isMainThread]` assertion/dispatch, missing fullscreen check, incorrect coordinate conversion instead of `[view convertPoint:pt fromView:nil]`, and signed integer type instead of `uint32_t` for `CGSWindowID`.
- **Fix:** Guard all FFI entry points for `NULL` handles and main-thread execution (`dispatch_async(dispatch_get_main_queue(), ...)` if called off-main), bail out safely in fullscreen mode, use `convertPoint:fromView:nil`, and type window IDs as `uint32_t`.

### 1.6 Diagnostic Redactor & Safe Export (`server_diagnostic_text.rs:27-123`, `server_setup.rs:798-880`)
- **Issue:**
  - `server_diagnostic_text.rs` treats `orphan_end` incorrectly when `first_end >= first_begin` (can redact non-secret text or leave PEM body exposed), fails to bound OSC escape stripping at `\n`, and misses short bearer/cookie/SSH-key secret patterns.
  - `server_setup.rs:798-880` exports raw unsanitized setup logs without `O_DIRECTORY | O_NOFOLLOW` or `fchmod(0600)`.
- **Fix:** Check `first_end < first_begin` for `orphan_end`, terminate OSC regex at `\x07|\x1b\\|\n`, expand secret regexes (including `Authorization:`, `Cookie:`, `x-api-key`, `ghp_`, `sk-`, private keys), pass all exported diagnostic logs through the redactor, and open export target directories with `O_DIRECTORY | O_NOFOLLOW` and `fchmod(0600)`.

---

## 2. Desktop Frontend UI Tightening

### 2.1 Mode, Queue & Composer Correctness
- **`RecoveryInvestigation.tsx:24`:** Default to `'auto'` when `supportsAuto(runtime)` is true (matching the server default), not `'full_control'`.
- **`MessageQueueTray.tsx:66-101` & `TaskView.tsx:113, 339-387, 578, 597`:**
  - Render `item.error` visibly on failed queue items.
  - Disable "Move Up" when the preceding item is already in `'steering'` state.
  - Preserve user draft/edit text if a send/edit command fails (only clear composer on confirmed server acceptance).
  - Add a synchronous `ref` re-entrancy lock on send/approve buttons so rapid double-clicks cannot submit duplicate commands.
  - Stop defaulting a missing provider selection to `'outpost-ollama'` (require explicit configured default or prompt user).

### 2.2 Cross-Server State Isolation & Mount Guards
- **`App.tsx:89-94, 424`, `SettingsWorkspace.tsx:28, 36, 72`, `ProviderSettings.tsx:131-181`, `RuntimeSettings.tsx:79-96`, `EnvironmentSettings.tsx:16-75`, `TaskView.tsx:205-285`:**
  - Key composer drafts and settings form state by `environmentId` (resetting local transient errors/modals on server switch so Server A's draft or error banner never bleeds into Server B).
  - Make `login.start` error banners dismissible.
  - Guard all async `useEffect`/action completions with an `active` / `mounted` ref (preventing stale responses from updating state after unmount or server switch) and surface browser control errors visibly instead of swallowing them.

### 2.3 Terminal Controller Deadlock & Connection Sync Bugs
- **`server-terminal/controller.ts:17, 66-74, 139, 175, 224`:**
  - Reset `this.rendering = false` inside `try/finally` and during idle eviction (currently an eviction mid-render permanently deadlocks `this.rendering = true`!).
  - Call `dispose()` for that environment's terminal controller whenever `environment_remove` fires.
- **`useConnection.ts:152-156, 208-267` & `live.ts:14-32`:**
  - Deduplicate the duplicate initial `runtime` fetch on connect.
  - Prevent failover reconnect churn by cancelling superseded reconnect timers when a healthy route succeeds.
  - Fix tombstone resurrection in `live.ts`: when a record deletion (`tombstone`) arrives, track its `(kind, id, revision)` so an out-of-order older snapshot/delta cannot resurrect a deleted record.

### 2.4 Keyboard Shortcuts, Focus, Dialogs & Render Purity
- **`App.tsx:283-317`, `WorkspacePanel.tsx:245-278`, `TaskView.tsx:324`, `TerminalPane.tsx:15-24`, `AnchorMenu.tsx:54-104`, `Interface.tsx:23`:**
  - Ignore global keyboard shortcuts (`Escape`, `Cmd+K`, etc.) when focus is inside the VNC `<canvas>` or `@xterm/xterm` terminal textarea so keystrokes aren't hijacked away from remote Chrome or SSH!
  - Replace native blocking `window.confirm()` calls with non-blocking React confirmation dialogs (consistent with the rest of the app and safe in Tauri WebView).
  - Deduplicate duplicate DOM `id="workspace-document-button"` attributes.
  - Prevent `RebootDialog` double-close and block `Escape` dismissal while a reboot/apply mutation is actively executing.
  - Fix `AnchorMenu` stale `onClose` closure (use a ref) and wire the ignored `dismiss` callback; guard `dialog.showModal()` with `if (!dialog.open)` so rapid double-triggers don't throw `InvalidStateError`.
- **`ActivityGroup.tsx:18-24`, `conversation-detail.tsx:17-21`, `WorkspacePanel.tsx:49, 86, 223`:**
  - Eliminate render-time state/prop mutation and in-place `.sort()` calls on prop arrays (copy `[...items].sort(...)` inside `useMemo`).
- **`api.ts:93-110` & `artifact-image.ts:15-45`:**
  - Do not lock the global `connection.busy` flag during slow 64 MiB artifact uploads (use per-upload progress state so the user can keep chatting/scrolling).
  - Memoize/cache decoded `atob` → `Blob` object URLs in `artifact-image.ts` (revoking URLs on cache eviction/unmount) instead of re-decoding multi-MB base64 strings on every render.

### 2.5 Low UI Hygiene Items (7 Fixes)
1. **`SetupTroubleshooting`:** Reset `guiding.current = false` inside `finally` so a rejected call never permanently sticks the guide button.
2. **`ExecutionEntry`:** Guard `navigator.clipboard?.writeText` for unavailability/rejection, and fix the broken `useMemo` dependency array that recomputes every render.
3. **`ImageViewer` / `ImagePreview`:** Guard `naturalWidth === 0 || naturalHeight === 0` before dividing to prevent `NaN` zoom/transform CSS values.
4. **`useSidebar`:** Pause the 120ms resize/poll observer when the window is hidden or sidebar is closed.
5. **`ServerInstall`:** Clear/update the install expiry countdown timer cleanly on unmount and state reset.
6. **`Environments.tsx` (archived `api` fencing):** Ensure archived/removed environment objects also stub `api` methods (not only `command`/`perform`) so archived views cannot fire accidental network calls.
7. **`main.tsx`:** Attach `.catch(...)` to top-level async bootstrap promises so startup errors display in the fallback UI instead of failing silently.

---

## 3. Verification & Acceptance Criteria

- [ ] **Rust:** `cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked --no-default-features` passes with new tests for `read_bounded`, `server_diagnostic_text` (`orphan_end`, OSC `\n`, short secrets), `oauth_callback` constant-time state, and `Registry::remove` cleanup.
- [ ] **Frontend:** `npm --prefix desktop run build && npm --prefix desktop test` passes with tests confirming:
  - Switching servers clears/isolates composer & settings state.
  - Tombstone events cannot be resurrected by stale deltas.
  - Global `Escape` does not hijack focus inside VNC or terminal panes.
  - `TerminalController` recovers cleanly after eviction mid-render.
  - Zero `window.confirm` calls remain in `desktop/src/`.
