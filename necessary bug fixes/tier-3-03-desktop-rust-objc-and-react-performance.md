# Tier 3 — Spec 03: Optimize Desktop Rust, Objective-C, React Rendering & Vite Bundle Size (F-05, F-06, F-07)

- **Tier / Priority:** Tier 3 — P2 (High Performance & Scalability)
- **Category:** Performance & Responsiveness (Native Thread Hygiene, SSE Parsing, React Rendering & Asset Size)
- **Findings Covered:** F-05, F-06, F-07 (Desktop)
- **Affected Files:**
  - **Objective-C & Rust (F-05, F-07):**
    - `desktop/src-tauri/native/window_controls.m` (lines 25–60)
    - `desktop/src-tauri/src/transport.rs` (lines 200–237, 420, 720), `environments.rs` (lines 553, 680–779), `managed_routes.rs` (line 197), `server_history.rs` (lines 290–309), `server_terminal.rs` (lines 360–386, 604–721), `oauth_callback.rs` (line 278), `server_setup.rs` (lines 967, 995, 1026–1092), `server_diagnostics.rs` (line 664), `server_restart.rs` (lines 281–284, 977), `server_lifecycle.rs` (lines 88–218), `server_install.rs` (lines 396–555, 651–790), `server_reboot.rs` (line 447), `sse.rs` (lines 9–28)
  - **React & Vite Bundle (F-06):**
    - `desktop/src/Environments.tsx` (lines 98, 133), `useConnection.ts` (line 171), `SharedMemory.tsx` (lines 62–82), `AutomaticUpdates.tsx` (lines 66–78), `automatic-updates.ts` (lines 217–220), `ChatHistory.tsx` (lines 43–87), `TaskView.tsx` (lines 296, 490–491, 569), `useConversationScroll.ts` (lines 141–148, 303–304), `BrowserViewer.tsx` (lines 16, 268, 405–430, 449–497), `main.tsx` / `vite.config.ts` / `desktop/src/assets/fonts/`

---

## 1. F-05 & F-07 (Desktop Native): Objective-C CPU Storm, Blocked Main/Tokio Threads, Unpooled HTTP & $O(N^2)$ SSE

### 1.1 `window_controls.m`: `NSWindowDidUpdateNotification` CPU Storm (`desktop/src-tauri/native/window_controls.m:25-60`)
- **How it works:** Registers an observer for `NSWindowDidUpdateNotification` which relayouts traffic-light buttons on **every single AppKit event loop tick** (mouse moves, cursor blinks, scrolling, animation frames — hundreds of times per second!).
- **Fix:** Replace `NSWindowDidUpdateNotification` with targeted geometry/state notifications (`NSWindowDidResizeNotification`, `NSWindowDidEnterFullScreenNotification`, `NSWindowDidExitFullScreenNotification`, `NSWindowDidEndLiveResizeNotification`) and short-circuit when target button frames haven't changed.

### 1.2 Synchronous `#[tauri::command]` Handlers Blocking the macOS AppKit Main Thread & Tokio Workers
- **How it works:**
  - Sync `#[tauri::command]` handlers (`transport.rs:720`, `environments.rs:680-779`, `server_history.rs:290-309`, `server_terminal.rs:604-721`, `oauth_callback.rs:278`, `server_setup.rs:1026-1092`, `server_diagnostics.rs:664`, `server_restart.rs:977`) execute blocking disk I/O, Keychain calls, mutex waits, and subprocess calls directly on Tauri's main/IPC dispatch thread — causing macOS spinning-beachball freezes.
  - Inside async Tokio tasks (`transport.rs:420`, `managed_routes.rs:197`, `server_lifecycle.rs:88-218`, `server_install.rs:651-790`), synchronous `std::fs` / `std::process::Command` / Keychain calls run directly on Tokio worker threads without `tokio::task::spawn_blocking`.
  - `server_terminal.rs:360-386` holds `Terminals.inner` `std::sync::Mutex` across `worker.join()` and `spawn()`, blocking all other terminal commands while an SSH process shuts down or spawns.
- **Fix:**
  - Convert blocking `#[tauri::command]` functions to `async fn` and offload blocking I/O / Keychain / subprocess work via `tokio::task::spawn_blocking`.
  - Release `Terminals.inner` lock **before** calling `worker.join()` or `Command::spawn()`.
  - Box the `2,880 B` enum variant in `server_restart.rs:281-284` to resolve the `clippy::large_enum_variant` stack bloat warning.

### 1.3 Per-Request `reqwest::Client` Construction (`transport.rs:200-237`, `environments.rs:553`, `managed_routes.rs:197`)
- **How it works:** Constructs a brand-new `reqwest::Client` (re-initializing TLS root stores, connection pools, and DNS resolvers) on **every single HTTP request**!
- **Fix:** Instantiate shared, pooled `reqwest::Client` instances once at startup (one `.no_proxy()` client for loopback/tunnel traffic, one standard client for remote discovery) and clone the cheap `Arc`-backed `Client` handle per call.

### 1.4 `sse.rs`: $O(N^2)$ Frame Scanning, Pre-Check Allocation, 16 MiB Retention & CRLF Bug (`desktop/src-tauri/src/sse.rs:9-28`)
```rust
self.buffer.extend_from_slice(bytes);
if self.buffer.len() > 16 * 1024 * 1024 {
    return Err("Live event exceeded the size limit".into());
}
while let Some(end) = self.buffer.windows(2).position(|part| part == b"\n\n") {
    let frame = self.buffer.drain(..end + 2).collect::<Vec<_>>();
```
- **Why it is a performance & correctness bug:**
  1. Checks `self.buffer.len() > 16 MiB` **after** `extend_from_slice` (allowing a huge chunk to allocate before rejection).
  2. Scans from index `0` on every chunk (`windows(2).position`) and `drain(..end + 2)` shifts remaining bytes in $O(N)$ on every frame → **$O(N^2)$ CPU** when receiving large multi-megabyte snapshots in small TCP chunks!
  3. Never calls `shrink_to(65536)` after draining a 15 MiB snapshot, permanently pinning 16 MiB of idle heap per server connection.
  4. Fails to recognize `\r\n\r\n` SSE delimiters (RFC/WHATWG SSE spec allows `\r\n`, `\n`, `\r`), and `data.trim()` throws a JSON parse error on a whitespace-only `data: ` keepalive frame (`!data.is_empty()` is `true` for `" "`).
- **Fix:**
  - Check `self.buffer.len().saturating_add(bytes.len()) > MAX_BUFFER` **before** extending.
  - Maintain a `scan_offset` cursor so delimiter scanning (`\n\n` or `\r\n\r\n`) is strictly $O(N)$ total across chunks; advance a read cursor `head` and compact only when `head` is large (or buffer empties), calling `shrink_to(65536)` when `capacity() > 262_144 && is_empty()`.
  - Check `!data.trim().is_empty()` before `serde_json::from_str`.

### 1.5 Archive Upload Copies & Tight Polling Loops (`server_install.rs:396-555`, `server_setup.rs:967, 995`, `server_reboot.rs:447`)
- **How it works:** Copies the 32.8 MiB `host-release.tar.gz` **4 times** across buffers/staging files during install with a tight 90s timeout; polls subprocess exit every **10ms–20ms** (`server_setup.rs:967, 995`, `server_reboot.rs:447`), burning idle CPU.
- **Fix:** Stream the release archive directly from the resource file to the SSH stdin/SFTP pipe in 64 KiB chunks (zero extra copies), scale upload timeout with archive size (minimum 300s), and use async `tokio::process::Child::wait()` / `try_wait` with 100–250ms backoff instead of 10ms busy-polling.

---

## 2. F-06: React Render Storms, Full `<App>` Remounts, Layout Thrash & 6.3 MB Eager Asset Bloat

### 2.1 Full `<App>` Remount on Every Chat Click (`desktop/src/Environments.tsx:98, 133`)
```tsx
setNavigation(value => value + 1);
...
<App key={`${navigation}:${ownerKey(selected)}:${registry.legacyMutationsRetired}`} ... />
```
- **Why this is severe:** Clicking **any chat in the sidebar** increments `navigation`, changing `<App>`'s React `key`! React **destroys and remounts the entire application DOM tree**, tearing down sidebar state, terminal instances, scroll containers, VNC canvases, memo caches, and CSS transitions on every single chat switch!
- **Fix:** Remove `navigation` from `<App key={...}>` (key `<App>` only on `ownerKey(selected)` — or don't even remount `<App>` across servers if state is cleanly keyed by `environmentId`). Pass `selectedTaskId` and a monotonic `navigationSeq` prop handled via `useEffect` inside `App` to update the active task without unmounting `<App>`.

### 2.2 Root Re-Render Storm on Every Streaming Token & Heartbeat (`useConnection.ts:171`, `SharedMemory.tsx:62-82`, `AutomaticUpdates.tsx:66-78`, `ChatHistory.tsx:43-87`, `TaskView.tsx:296, 490-491, 569`)
- **How it works:**
  1. `useConnection.ts:171` executes `setLastSync(new Date())` on **every incoming SSE heartbeat and streaming text delta**, generating a brand-new `Date` object and connection reference that re-renders `<Environments>`, `<App>`, `<Sidebar>`, `<ChatHistory>`, and `<TaskView>` 20–60 times per second during LLM streaming!
  2. `SharedMemory.tsx:62-82` has a `useEffect` with **no dependency array**, re-running on every single render.
  3. `AutomaticUpdates.tsx:66-78` constructs a new unmemoized context `value={{ ... }}` object every render, forcing every consumer to re-render.
  4. `ChatHistory.tsx:43-87` runs $O(T \times N)$ scans over all records for every task on every render.
  5. `TaskView.tsx:296, 490-491, 569` computes `taskRunStatus` unmemoized and passes fresh inline arrow callbacks (`onReview`, `onOpenFile`, `onRetryTask`, `onOpenBrowser`) into `memo(TaskConversation)`, completely **defeating `React.memo`** on every keystroke and token!
- **Fix:**
  - Throttle `lastSync` UI updates to at most once every `5s` (or store live timestamp in a ref and update state only when connectivity changes).
  - Add proper dependency arrays in `SharedMemory.tsx`; wrap `AutomaticUpdates` context value in `useMemo`.
  - Pre-index records by `taskId` and `kind` once per snapshot/delta update in a `Map` (eliminating $O(T \times N)$ scans in `ChatHistory` and `TaskView`).
  - Memoize `taskRunStatus` (`useMemo`) and stabilize callbacks passed to `TaskConversation` (`useCallback`).

### 2.3 $O(D \times \text{depth})$ Layout Thrash on Every Token & Scroll (`useConversationScroll.ts:141-148, 303-304`)
- **How it works:** Calls `element.getBoundingClientRect()` inside loops walking DOM nodes on every streaming token and scroll event, forcing synchronous browser layout recalculations (reflows) and dropping frames below 15 fps on long chats.
- **Fix:** Batch scroll/anchor measurements inside a single `requestAnimationFrame` callback, use `ResizeObserver` / `IntersectionObserver` for bottom-sticky detection, and compute relative offsets via `offsetTop` or a single `getBoundingClientRect()` on the sentinel element instead of iterating all message nodes.

### 2.4 `BrowserViewer.tsx` Infinite `ResizeObserver` Loop & `automatic-updates.ts` Unbounded Polling
- **`BrowserViewer.tsx:268, 405-430, 449-497`:**
  - `viewportWidth` and `viewportHeight` are listed in the `ResizeObserver` `useEffect` dependency array — every resize updates state → tears down and recreates the `ResizeObserver` → triggers another resize callback every 240ms in a loop!
  - VNC disconnect retries every fixed `2s–3s` forever with zero exponential backoff or max-retry pause when hidden/offline.
  - A `1s` `setInterval(() => setNow(Date.now()), 1000)` re-renders the entire 1,000-line `BrowserViewer` every second just to update a countdown timer.
- **`automatic-updates.ts:217-220`:** Polls `server_update_status` every `2s` indefinitely with no deadline/backoff and never prunes completed entries.
- **Fix:** Store latest viewport dimensions in refs (removing `viewportWidth`/`viewportHeight` from the `ResizeObserver` effect deps); extract the countdown label into a tiny isolated `<LeaseCountdown />` child component; add capped exponential backoff (`1s → 2s → 4s → 8s → 30s`) to VNC reconnects (pausing when `document.hidden`); add a 15-minute deadline + pruning to `automatic-updates.ts` polling.

### 2.5 1.55 MB Eager JS Bundle, 542 KB Unused `#a2ui` Prod Chunk & 4.77 MB Un-Subsetted Fonts
- **Empirically verified via `npm --prefix desktop run build`:**
  - `index-pKjcX1GP.js` = **1,335.58 kB** (375.77 kB gzip) + `jsx-runtime` = **219.41 kB** — eagerly bundles `@novnc/novnc`, `@xterm/xterm`, and all Settings panels into the initial boot chunk (and `@novnc/novnc`'s top-level await breaks esbuild tests in `tier-1-05`!).
  - `preview-j3VU2nch.js` = **541.94 kB** — ships `#a2ui` dev preview (plus its vulnerable `zod`/`dompurify` dependencies!) inside the production bundle.
  - `GoogleSansFlex.woff2` (1.45 MB) + `GoogleSans.woff2` (1.59 MB) + `GoogleSans-Italic.woff2` (1.73 MB) = **4.77 MB** of un-subsetted fonts (plus duplicate copies of `GoogleSansFlex.woff2` in the repo!).
- **Fix:**
  - Lazy-load `BrowserViewer` (`@novnc/novnc`), `TerminalPane` (`@xterm/xterm`), and `SettingsWorkspace` via `React.lazy()` + `Suspense`.
  - Gate `#a2ui` strictly behind `import.meta.env.DEV` so Vite tree-shakes the entire 542 KB preview chunk out of production builds.
  - Subset `GoogleSans*.woff2` to Latin + Latin-Extended + common punctuation/symbols (reducing 4.77 MB to ~150–300 KB) and delete duplicate font copies.

---

## 3. Verification & Acceptance Criteria

- [ ] **Rust & Obj-C:**
  - `window_controls.m` no longer subscribes to `NSWindowDidUpdateNotification`.
  - `cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --locked --all-targets` reports zero `large_enum_variant` warnings.
  - `sse.rs` unit tests verify `\r\n\r\n` frames, whitespace-only `data: ` frames, pre-allocation size rejection, buffer capacity shrinking after large snapshots, and `< 20ms` parsing of a 10 MiB chunked snapshot.
- [ ] **React & Bundle:**
  - Switching chats in the sidebar does NOT unmount `<App>` (verified in Playwright by asserting a mounted sentinel ref / DOM node identity persists across chat switches).
  - `BrowserViewer` `ResizeObserver` does not re-subscribe on viewport resize; `TaskConversation` does not re-render on unrelated composer keystrokes.
  - `npm --prefix desktop run build` produces main entry bundle **`< 500 kB`** (down from 1,335 kB), zero `#a2ui` chunk in `dist/`, and font assets **`< 500 kB`** total.
