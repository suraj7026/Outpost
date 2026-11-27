# Tier 1 — Spec 04: Fix Storage, Backup/Import Integrity & Browser/VNC Process Lifecycle (P-07)

- **Tier / Priority:** Tier 1 — P1 (High Production-Readiness Blocker)
- **Category:** Production Readiness / Data Integrity & Browser Stability
- **Findings Covered:** P-07 (Storage, Backup/Import, Postgres, Browser Engine & VNC Proxy)
- **Affected Files:**
  - `server/reliability/backup.ts` (lines 16–43)
  - `server/reliability/import/sqlite-source.ts` (lines 9–26, 53–61)
  - `server/core/ledger.ts` (lines 123–153)
  - `server/storage/postgres.ts` (lines 206, 234, 258–277) & `server/storage/migrations.ts` (lines 23–28)
  - `server/gateway/http.ts` (lines 163–168) & `server/browser/vnc-proxy.ts` (lines 204, 233–246, 313–314)
  - `server/browser/engine.ts` (lines 202–205, 238–252, 375–402)
  - `server/browser/control.ts` (lines 97–101, 170–251)
  - `server/browser/sessions.ts` (lines 253–254, 420–449, 664–675) & `server/browser/direct.ts` (lines 90–101)
  - `server/browser-engine/daemon.py` (lines 42–43, 354–356)
  - `server/browser-engine/display.py` (lines 113–190, 348–426, 487–545, 620–627)
  - `server/browser-engine/human_input.py` (lines 245–253)
  - `server/browser-engine/cdp_passive.py` (lines 557, 667, 819)

---

## Overview

This specification fixes **data-corrupting backup/import/compaction bugs** in the persistence layer and **process-crashing, orphan-leaking, and deadlocking defects** in the browser/VNC engine.

---

## 1. `backup.ts`: Uncheckpointed WAL Snapshots, Missing Size Checks & Non-Atomic Restore

### How the Current Code Works

In `server/reliability/backup.ts:16-43`:
1. **Uncheckpointed WAL read (`lines 16-23`):** `createBackup()` creates a snapshot via `VACUUM INTO`, then instantiates `new Ledger(snapshot)` (which immediately runs `PRAGMA journal_mode = WAL` and creates `snapshot.sqlite-wal`), and **reads `snapshot` bytes on line 20 before calling `frozen.close()`**! Any changes written by `new Ledger(snapshot)` (migrations, pragma mutations) sit inside the uncheckpointed `-wal` file and are missing from the backup archive.
2. **Skipped 128 MiB limit when `artifacts.length === 0`:** The total-size guard only executes inside the artifact loop, allowing a >128 MiB SQLite database with zero artifacts to bypass the limit.
3. **Unbounded `restoreBackup` & partial-failure corruption:** `restoreBackup()` calls `readFileSync(backupPath)` **before** checking the 200 MiB file-size cap; omits a duplicate artifact-ID check (allowing one backup entry to overwrite another); and extracts artifacts directly into the destination directory without staging, leaving partial/corrupted files if an error occurs mid-restore.
4. **Non-atomic write & 6× RAM amplification:** Base64-encodes the entire DB and all artifacts into a single JSON string in memory (~6× peak RAM) and writes directly with `writeFileSync`.

### What Needs to Be Tightened

- In `createBackup()`:
  - Do **not** open the `VACUUM INTO` snapshot in WAL mode. Verify it read-only (or run `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA journal_mode = DELETE`, then **`frozen.close()` first** before reading bytes).
  - Enforce the `128 MiB` budget unconditionally (on DB bytes alone as well as DB + artifacts).
  - Write backup output atomically (`<target>.tmp` → `fsync` → `renameSync`).
- In `restoreBackup()`:
  - `statSync(backupPath).size <= 200 MiB` **before** reading.
  - Reject duplicate artifact IDs (`Set` check).
  - Stage DB + all artifacts in a sibling temp directory (`<dest>.restore-<uuid>`), validate integrity (`PRAGMA integrity_check`), and atomically swap into place on success (cleaning up temp dir on failure).

---

## 2. `sqlite-source.ts`: Rejects 100% of Real Outpost SQLite Databases

### How the Current Code Works

In `server/reliability/import/sqlite-source.ts:9-26, 53-61`:
- The importer validates every table and index in `sqlite_master` against a strict hardcoded allowlist (`EXPECTED_TABLES`, `EXPECTED_INDEXES`).
- That allowlist **omits**:
  - `installation_identity` (created by `server/environment/installation.ts:14-16` and `initialize.ts:22`)
  - `credential_leases` and its autoindex `sqlite_autoindex_credential_leases_1` (created by `server/gateway/coordinator.ts:66`)

### Why This Is a Production Blocker

Running the SQLite-to-Postgres importer against **any real Outpost installation** fails immediately with `unsupported_schema`, making database migration impossible.

### What Needs to Be Tightened

- Add `installation_identity` and `credential_leases` (plus `sqlite_autoindex_credential_leases_1` and any new indexes added in `tier-3-01` such as `outbox` and `replay_cache`) to the importer's schema allowlist and export/import handlers.
- Add an integration test that initializes a real `Coordinator` + `initialize()` database, inserts records across every table, and runs `sqlite-source` end-to-end so future schema additions cannot silently drift out of sync.

---

## 3. `Ledger.compact()`: Silent Event Loss for Lagging SSE Clients

### How the Current Code Works

In `server/core/ledger.ts:123-153`:
- `compact()` deletes older rows from the `events` table (`DELETE FROM events WHERE id <= ?`), but **never persists a `compacted_through` watermark**.
- When a lagging desktop client reconnects with `since = 42` after events `1..500` were compacted, `eventsAfter(42)` simply returns events starting from `501` — silently skipping `43..500` instead of telling the client its cursor expired.

### What Needs to Be Tightened

- Persist `compacted_through` in a `ledger_meta` table (updated atomically inside `compact()`'s transaction).
- In `eventsAfter(since)` (and the SSE endpoint), if `since > 0 && since < compactedThrough`, throw a typed `Fault('cursor_compacted', ..., 410)` (or trigger an explicit SSE `resync` / full snapshot event) so clients never miss state transitions silently.

---

## 4. Postgres Storage: Aborted Transaction Pool Poisoning, `Ownership` Memory Leak & Missing Index

### How the Current Code Works

In `server/storage/postgres.ts:206, 234, 258-277` and `server/storage/migrations.ts:23-28`:
1. In transaction `catch` blocks, `await client.query('ROLLBACK')` errors are swallowed and `finally { client.release(); }` returns the client to the pool **without passing `destroy = true`**. A connection whose `ROLLBACK` failed remains stuck in `25P02 current transaction is aborted`, poisoning subsequent unrelated requests that check it out of the pool!
2. `Ownership.release()` releases the Postgres advisory lock but **never deletes the entry from `this.owners`**, leaking memory unboundedly over time.
3. `migrations.ts:23-28` omits a composite index on `(kind, updated_at DESC, id)`, forcing sequential scans on list queries.

### What Needs to Be Tightened

- Track `let rollbackFailed = false;` in transaction `catch`; if `ROLLBACK` throws, set `rollbackFailed = true` and call `client.release(rollbackFailed)` (passing `true` destroys the broken connection).
- Delete the key from `this.owners` inside `Ownership.release()`'s `finally` block.
- Add a migration creating `CREATE INDEX IF NOT EXISTS records_kind_updated_id_idx ON records (kind, updated_at DESC, id)`.

---

## 5. VNC Proxy & HTTP Upgrade Uncaught Crashes (`ERR_INVALID_URL`, Pre-Connect Errors, Timeouts)

### How the Current Code Works

In `server/gateway/http.ts:163-168` and `server/browser/vnc-proxy.ts:204, 233-246, 313-314`:
1. **`new URL(req.url, ...)` uncaught crash:** The `upgrade` event handler in `http.ts:163-168` calls `vncProxy.handleUpgrade(req, socket, head)` without a `try/catch`; `vnc-proxy.ts:204` calls `new URL(req.url, 'http://localhost')`, which throws `ERR_INVALID_URL` on malformed request targets (e.g., `http://[::1` or bad host headers) and **crashes the entire coordinator process**.
2. **Unhandled client socket `'error'` before upstream connects (`lines 233-246`):** `socket.on('error', ...)` is only attached **after** the upstream TCP connection to `x11vnc`/`Xvnc` finishes connecting. If the client resets the TCP connection while `net.connect` is in flight, Node emits an unhandled `'error'` event on `socket` → **process crash**.
3. **No upstream connect timeout & no WebSocket ping/pong keepalive (`lines 233, 313-314`):** Hung upstream connections stay open indefinitely and dead NAT/SSH-tunnel clients leak VNC sockets forever.

### What Needs to Be Tightened

- Wrap the entire `upgrade` handler in `http.ts` and `handleUpgrade()` in `try/catch`, destroying `socket` with `HTTP/1.1 400 Bad Request` on invalid URLs.
- Attach `socket.on('error', cleanup)` and `socket.on('close', cleanup)` **immediately at entry** to `handleUpgrade()` (before any async call or `net.connect`).
- Add a 5-second upstream connect timeout (`upstream.setTimeout(5_000)` cleared on `'connect'`) and a 30-second WebSocket Ping/Pong heartbeat that terminates unresponsive clients.

---

## 6. Browser Engine & Python Daemon Lifecycle, Orphan Chrome Trees & `xclip` Deadlock

### How the Current Code Works

1. **Orphan Chrome/Xvnc trees & `EPIPE` crashes (`server/browser/engine.ts:202-205, 238-252, 375-402`):**
   - `engine.ts` spawns `daemon.py` **without `detached: true`**, so killing the daemon on timeout/shutdown cannot signal a dedicated process group — leaving orphan `Xvnc`/`Xvfb`, `openbox`, `x11vnc`, and `chrome` processes holding RAM and display sockets.
   - `close()` sets `this.alive = false` immediately, short-circuiting `finish()` before process exit cleanup runs.
   - Missing `child.stdin.on('error', ...)` causes unhandled `EPIPE` crashes if `daemon.py` dies mid-write.
2. **Dead Chrome zombie loop & unsafe signal handler (`server/browser-engine/daemon.py:42-43, 354-356`):**
   - `daemon.py:42-43` catches dead Chrome in its loop and keeps running forever instead of exiting, so `engine.ts` believes the session is still alive while every action fails.
   - `daemon.py:354-356` calls `daemon.stop()` (which invokes subprocess/I/O/logging locks) directly inside a Python signal handler — causing re-entrancy deadlocks.
3. **`display.py` race conditions & blind cleanup (`server/browser-engine/display.py:113-190, 348-426, 487-545, 620-627`):**
   - Display number and TCP port probing suffer TOCTOU races under concurrent session launches; `stderr=subprocess.DEVNULL` hides every X11/Chrome startup failure.
   - Stale `/tmp/.X<N>-lock` + `/tmp/.X11-unix/X<N>` files are mishandled; `SingletonLock` in Chrome profile is unlinked blindly without checking if a live Chrome PID owns it (risking SQLite profile DB corruption).
   - `is_alive()` checks only Chrome/Xvfb, ignoring dead `x11vnc` or `openbox`.
   - `resize` (`lines 487-545`) checks `mode_name in xrandr_output` via substring match (`"800x600"` falsely matches `"1800x600"`!), and repeatedly calls `xrandr --newmode` without pruning old custom modes, exhausting RandR mode slots.
4. **`xclip` 5-second deadlock on every non-ASCII/long paste (`server/browser-engine/human_input.py:245-253`):**
   - `subprocess.Popen(['xclip', '-selection', 'clipboard'], stdin=PIPE, stderr=PIPE)` forks a background X11 selection-owner child that **inherits the `stderr` pipe** and keeps it open until another app takes the clipboard. Calling `proc.communicate(timeout=5)` waits for `stderr` EOF and **blocks for the full 5-second timeout on every single paste**!
5. **`cdp_passive.py` defects (`lines 557, 667, 819`):**
   - Detects crashed tabs via English-only string `"aw, snap"` (fails on non-English locales / Chrome variations; should check CDP `Inspector.targetCrashed` event + `Target.getTargetInfo`).
   - Hardcoded toolbar/bottom-bar coordinate offset shifts clicks when Chrome's download/infobar appears; single-document AX/DOM traversal misses same-origin iframes; `browser_ws_path` is stored but unused.

### What Needs to Be Tightened

- **`engine.ts`:** Spawn `daemon.py` with `detached: true` (and `PR_SET_PDEATHSIG` inside `daemon.py` on Linux so parent death tears down children), attach `child.stdin.on('error', () => {})`, keep `finish()` idempotent without short-circuiting on `alive`, and send `SIGTERM` → `SIGKILL` to `-child.pid` while `!exited`.
- **`daemon.py`:** Replace `daemon.stop()` in signal handler with setting a `stop_event = threading.Event()` (and waking the main loop). Monitor Chrome, X11, openbox, and VNC liveness; if any critical process dies unexpectedly, emit a structured exit reason and terminate cleanly so `engine.ts` can recreate the session.
- **`display.py`:** Use atomic `O_CREAT|O_EXCL` lockfiles or Xvnc `-displayfd` / atomic display allocation; check PID inside `SingletonLock` before removing; capture bounded startup stderr into a ring buffer for error reporting; check `openbox` and `x11vnc` in `is_alive()`; match exact regex `r'^\s*' + re.escape(mode_name) + r'\b'` in `xrandr` output and reuse/clean custom RandR modes.
- **`human_input.py`:** Redirect `xclip` `stdout=DEVNULL, stderr=DEVNULL` (and `close_fds=True`) so `communicate()` returns immediately once `xclip` forks its selection owner, eliminating the 5s freeze. (Also see `tier-2-03` for avoiding clipboard retention of secrets.)
- **`cdp_passive.py`:** Subscribe to `Inspector.targetCrashed` for locale-independent crash detection, compute exact viewport/window chrome offsets from CDP `Page.getLayoutMetrics` / `Browser.getWindowBounds`, and traverse child frames (`Page.getFrameTree` / `DOMSnapshot` documents) where applicable.

---

## 7. Browser Control & Session Manager Concurrency Races

### How the Current Code Works

1. **Permanent `'releasing'` deadlock & `openForHuman` TOCTOU (`server/browser/control.ts:97-101, 170-251`):**
   - `releaseControl()` sets `lease.state = 'releasing'` before an async teardown step. If that step throws, `lease.state` remains `'releasing'` permanently — locking out both human and agent control until coordinator restart.
   - `openForHuman()` checks for an existing session before awaiting async spawn without a per-task/per-key mutex, allowing two simultaneous clicks to double-spawn two Chrome sessions for the same task, and captures `now` before the slow spawn so the lease TTL starts already partially expired.
2. **`maxSessions` bypass, unlocked mutations & `browser.close` killing human takeover (`server/browser/sessions.ts:253-254, 420-449, 664-675`, `server/browser/direct.ts:90-101`):**
   - `sessions.ts:253-254` checks `this.sessions.size >= this.maxSessions` before awaiting launch without counting `inFlight` launches, allowing concurrent callers to blow past `maxSessions`.
   - `resize()`, `reload()`, `cookiesExport()`, and `cookiesImport()` bypass the per-session action lock (`withSessionLock`), racing with active agent actions and human input.
   - `direct.ts:90-101` executes `browser.close` without checking whether a human takeover lease is active — letting an agent abruptly kill a browser window the user is actively signing into!

### What Needs to Be Tightened

- Wrap `releaseControl()` in `try/finally` so the lease always transitions out of `'releasing'` (releasing the lock or marking error state cleanly).
- Serialize `openForHuman()` and session creation per `taskId`, reserve a slot against `this.sessions.size + this.pendingCreates` before awaiting launch, and compute lease `expiresAt` **after** the session is ready.
- Route `resize`, `reload`, `cookiesExport`, and `cookiesImport` through the per-session mutex.
- Reject agent-initiated `browser.close` with `browser_human_control_active` whenever a human takeover lease is held on that session.

---

## 8. Verification & Acceptance Criteria

- [ ] Backup/import tests prove:
  - `createBackup()` produces a valid SQLite DB with zero missing WAL rows and respects the 128 MiB limit even with 0 artifacts.
  - `restoreBackup()` rejects >200 MiB files before reading, rejects duplicate artifact IDs, and leaves destination untouched on mid-restore failure.
  - `sqlite-source.ts` imports a real initialized Coordinator SQLite database (including `installation_identity` and `credential_leases`) cleanly.
  - `Ledger.compact()` persists `compacted_through` and returns `cursor_compacted` (`410`) for stale cursors.
- [ ] Postgres unit test proves failed `ROLLBACK` calls `client.release(true)` and `Ownership.release()` cleans `this.owners`.
- [ ] VNC proxy tests prove malformed upgrade URLs and pre-connect socket resets do not crash the process.
- [ ] Browser engine tests (`server/browser-engine/.venv/bin/pytest` + TS tests) prove:
  - `xclip` paste completes in `< 500ms` (not 5s).
  - `xrandr` mode check distinguishes `800x600` from `1800x600`.
  - `daemon.py` exits cleanly when Chrome dies, and `engine.ts` reaps the entire process group with zero orphans.
  - Concurrent `openForHuman` / session creation respects `maxSessions` with no double-spawn, `releaseControl()` cannot wedge in `'releasing'`, and `browser.close` is rejected during active human takeover.
