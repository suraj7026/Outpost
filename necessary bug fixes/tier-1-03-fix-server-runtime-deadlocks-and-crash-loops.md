# Tier 1 — Spec 03: Fix Server Runtime Deadlocks, Starvation, Crash Loops & Worker Reliability (P-04, P-07)

- **Tier / Priority:** Tier 1 — P1 (High Production-Readiness Blocker)
- **Category:** Production Readiness / Concurrency, Crash Resilience & Operational Reliability
- **Findings Covered:** P-04, P-07 (Server Runtime, Pi Management, Processes & Notifier)
- **Affected Files:**
  - `server/pi-management/session-extensions.ts` (lines 103–109)
  - `server/pi-management/session-background.ts` (lines 43–48, 114–160, 380–434)
  - `server/pi-worker/runs.ts` (lines 175–190, 238)
  - `server/pi-adapter/runtime.ts` (lines 121–145)
  - `server/gateway/coordinator.ts` (lines 73, 524–563, 590–600)
  - `server/main.ts` (lines 72–89)
  - `server/scheduler/scheduler.ts` (lines 135–225)
  - `server/tasks/tasks.ts` (lines 89–102)
  - `server/gateway/live.ts` (lines 21, 58–88) & `server/gateway/http.ts` (lines 158–161)
  - `server/pi-adapter/remote-runtime.ts` (lines 26–55, 176–196)
  - `server/pi-management/profile.ts` (lines 29–31, 43–56, 97–109, 218–223)
  - `server/pi-management/auth-flows.ts` (lines 107–109)
  - `server/pi-management/ollama-cloud.ts` (lines 8–35)
  - `deploy/agent/host-executor.mjs` (lines 48–78) & `server/processes/runner.ts` (lines 21–43)
  - `server/notifier/apns.ts` (lines 9–52)

---

## Overview

This specification resolves **12 concrete server-side deadlock, starvation, unhandled-rejection, and crash-loop defects** across the coordinator, Pi worker, process runner, and APNs notifier. Any single one of these can wedge a running Outpost server or crash-loop systemd in production.

---

## 1. P-04: Infinite `SessionBackground.drain()` Deadlock Blocking Session Disposal

### How the Current Code Works

In `server/pi-management/session-extensions.ts:103-109`:
```ts
dispose: async (session) => {
  await background.drain();
  background.release();
  ...
  session.dispose();
}
```
And `server/pi-management/session-background.ts:114-160`:
- `drain()` loops `while (this.active)` sleeping 50ms indefinitely with **no timeout**.
- `this.active` returns `true` whenever `owned.unknown === true` (e.g., an unrecognized/corrupt journal file) or whenever a child subagent failed to exit during `cancel()`.
- Both `server/pi-worker/runs.ts:175-190` and `server/pi-adapter/runtime.ts:121-138` `await extensions.dispose(session)` during cancellation, abort, and maintenance hold.

### Why This Is a Production Blocker

If any subagent fails to terminate within `cancel()`'s timeout or if `owned.unknown` becomes `true`, `dispose()` **hangs forever** before releasing the session or background watcher — permanently wedging the task, leaking the Pi session, and blocking maintenance/updates indefinitely.

### What Needs to Be Tightened

1. **Add a hard deadline to `SessionBackground.drain(timeoutMs = 5_000)`:**
   - Stop waiting when `Date.now() >= deadline`, escalate termination (`SIGKILL`) to any tracked child PIDs still alive, log a structured warning with remaining run IDs, and return `{ drained: false, remaining }` instead of looping forever.
2. **Ensure `dispose()` always executes cleanup in `try/finally`:**
   - Always invoke `background.release()` and `session.dispose()` even if `drain()` times out or throws.

---

## 2. Outbox `LIMIT 20` Self-Deadlock, Poison Rows & Serial 5-Minute Stalls

### How the Current Code Works

In `server/gateway/coordinator.ts:524-563, 590-600` and `server/main.ts:72-89`:
1. **`LIMIT 20` starvation:** `drainOutbox()` queries `SELECT ... FROM outbox ORDER BY id ASC LIMIT 20`. While a task is waiting for human approval (`waiting_approval`), queued `task.steer` or `queue.steer` rows remain in the outbox and are skipped on each pass. Once 20 skipped rows accumulate ahead of row #21 (`action.dispatch` or another task's work), row #21 is **never read**, permanently deadlocking approvals and every other task on the server.
2. **Serial 5-minute `draining` freeze:** `drainWork()` serially `await`s `gate.dispatch()` (which can block for up to 300s waiting on host/browser execution) and `main.ts:79` serially `await`s up to 20 APNs network calls **inside the single `draining = true` lock**, stalling all other tasks and notifications behind one slow tool or push.
3. **Poison-row fatal abort (`coordinator.ts:528-555`):** Payload JSON/schema parsing happens **outside** any per-row `try/catch`. One corrupted outbox row aborts `drainWork()` on every tick forever.
4. **Unbounded 11–16s retry loop:** When `runtime.isActive()` stays unsettled after abort, `drainWork()` reschedules at 11–16s forever with no exponential backoff or cap.

### What Needs to Be Tightened

1. **Keyset pagination / per-kind scheduling for the outbox:**
   - Iterate outbox rows in pages (`WHERE id > lastId ORDER BY id ASC LIMIT 50`) rather than stopping after the first 20 skipped rows, OR maintain a `next_attempt_at` timestamp column on `outbox` so deferred rows are pushed behind ready rows (`WHERE next_attempt_at <= ?`).
2. **Decouple long-running dispatches & APNs from the coordinator drain loop:**
   - `drainWork()` should claim and transition `action.dispatch` rows synchronously and launch `gate.dispatch()` asynchronously (tracked in `this.inFlightDispatches` with a concurrency cap and `.catch()` error handling) rather than `await`ing 300s inline.
   - Move APNs delivery into its own independent async worker loop outside `drainWork()`.
3. **Per-row `try/catch` poison quarantine:**
   - Wrap each outbox row's parse and dispatch in `try/catch`. On permanent schema/parse failure, move the row to a dead-letter state (`failed_at`, `error`) and log it instead of halting subsequent rows.
4. **Bounded backoff for unsettled runtimes:**
   - Apply capped exponential backoff (`1s → 2s → 4s → ... → 60s`) with a max-retry alert for unsettled `runtime.isActive()` states.

---

## 3. Single Bad Automation Kills `Scheduler.tick()` & Coordinator `drain()`

### How the Current Code Works

In `server/scheduler/scheduler.ts:135-225` and `server/main.ts:76-81`:
- `Scheduler.tick()` processes every due automation inside a **single SQLite transaction** with no per-automation `try/catch`.
- `main.ts:76-81` calls `scheduler.tick()` ahead of other periodic work without isolating individual automation failures.

### Why This Is a Production Blocker

One automation with a corrupt schedule expression, invalid timezone, or missing task reference throws inside the transaction, rolling back **all** other healthy automations and repeatedly crashing the tick cycle.

### What Needs to Be Tightened

- Process each due automation in its own isolated `try/catch` (and per-automation transaction or savepoint).
- On persistent error (e.g., invalid cron/timezone), record `lastError` and advance/pause the failing automation with backoff so all other automations continue firing normally.

---

## 4. Expired `maintenance_checkpoint` Startup Crash Loop

### How the Current Code Works

In `server/tasks/tasks.ts:89-102` and `server/gateway/coordinator.ts:73`:
- During coordinator startup, `this.tasks.recover()` checks `maintenance_checkpoint`. If the checkpoint exists and `expiresAt < Date.now()` (for instance, after a power outage or multi-hour maintenance window), `recover()` **throws an unhandled error** inside the constructor/boot sequence.
- Systemd immediately restarts the coordinator every 3 seconds, hitting the exact same expired checkpoint in an **infinite startup crash loop**.

### What Needs to Be Tightened

- In `Tasks.recover()`, treat an expired `maintenance_checkpoint` as an **explicit recoverable degraded state** rather than throwing during boot:
  - Mark the checkpoint `state: 'expired'`, preserve `recovery.dispatchEnabled = false` (fail-safe: do not silently resume halted dispatch if the operator needs to inspect), emit a visible recovery/inbox notice, and allow the coordinator HTTP/SSE API to boot cleanly so the user can inspect and resume from the desktop app.

---

## 5. `LiveFeed.serve()` Uncaught Timer Exceptions, `ERR_HTTP_HEADERS_SENT` & Timer Leaks

### How the Current Code Works

In `server/gateway/live.ts:21, 58-88` and `server/gateway/http.ts:158-161`:
1. `serve()` calls `res.writeHead(200, ...)` and `res.flushHeaders()` **before** calling `db.snapshot()`. If `db.snapshot()` throws (or exceeds size/serialization), `http.ts`'s error handler tries to write a `500` JSON response onto already-flushed headers → `ERR_HTTP_HEADERS_SENT` unhandled rejection crashing Node.
2. The 50ms `setInterval` callback (`line 58`) has **no `try/catch`**; any transient SQLite `SQLITE_BUSY` or closed-socket write throws an uncaught exception crashing the entire coordinator.
3. `live.close()` clears `setInterval` handles but leaks pending debounce timers in `this.timers`.

### What Needs to Be Tightened

- Fetch and serialize the initial snapshot **before** calling `res.writeHead(200, ...)`. If snapshot fails, let `http.ts` send a normal `500` / `410` error response.
- Wrap every timer callback and stream write in `try/catch`, closing only the affected SSE connection on error (`!res.writableEnded && !res.destroyed`).
- Clear and delete every entry in `this.timers` inside `live.close()` and on client `'close'`. (Also see `tier-3-01` for replacing the 50ms poll loop with event-driven pushes.)

---

## 6. `RemotePiRuntime` Permanent `needsAttention` Deadlock

### How the Current Code Works

In `server/pi-adapter/remote-runtime.ts:26-55, 176-196`:
- `abort()` uses a 5-second `settleAbort` timeout; concurrent `abort()` and stream `catch` handlers race on clearing `this.current`.
- Once `this.current` is cleared while `this.needsAttention = true`, there is **no code path** that can ever clear `needsAttention` (future `run()` calls refuse to start because `needsAttention` is stuck `true`, and `abort()` is a no-op because `this.current` is `null`).

### What Needs to Be Tightened

- Deduplicate concurrent `abort()` calls by sharing a single `abortInFlight` promise.
- Provide an explicit reconciliation path: when `needsAttention === true`, allow a subsequent `probe()` / worker status check (confirming the remote worker no longer has an active run for `taskId`) to clear `needsAttention = false` automatically, or reset it on explicit operator `task.resume`/`task.cancel` after confirming worker idle state.

---

## 7. `PiProfile` Stale Lock, Split-Brain Credential Writes & Unbounded File Reads

### How the Current Code Works

In `server/pi-management/profile.ts:29-31, 43-56, 97-109, 218-223`:
1. `.outpost-configuration-lock` is created via `mkdirSync`; if the worker crashes or is `SIGKILL`ed while holding it, the directory is **never recovered** — permanently blocking all provider/credential changes.
2. `importCredential()` renames `models.json` **before** `auth.json` commits, leaving split-brain provider configs if `auth.json` fails.
3. `.outpost-maintenance.json` is written directly with `writeFileSync` (non-atomic — torn JSON on crash).
4. JSON reader calls `readFileSync` on the entire file **before** checking the 4 MB size cap.

### What Needs to Be Tightened

- Write `{ pid, startedAt }` inside the lock (or use `flock` on `.outpost-configuration.lock`); if a lock is older than a staleness threshold and its PID is dead, log and reclaim atomically.
- Commit `auth.json` **first** (atomic write + `fsync`), then `models.json` (and roll back `auth.json` if `models.json` fails).
- Write `.outpost-maintenance.json` via atomic temp-file + `renameSync`.
- Check `statSync(path).size <= MAX_PROFILE_BYTES` (via `fstatSync` on an opened fd) **before** reading into memory.

---

## 8. `SessionWorkJournal` Orphaned `.tmp` Poison & UUID `sessionId` Mismatch

### How the Current Code Works

In `server/pi-management/session-background.ts:380-434`:
- The constructor iterates **every file** in `.outpost-native-work`, including orphaned `*.tmp` atomic-write staging files left behind by a crash. Because `*.tmp` does not parse as a valid journal record, the constructor permanently sets `this.unknown = true` (which in turn triggers the P-04 infinite `drain()` deadlock!).
- `discoverNativeWork()` checks `status.sessionId` format and flags valid UUID `sessionId` values as `unknown = true`.

### What Needs to Be Tightened

- Ignore (and safely prune when stale) `*.tmp` staging files in `.outpost-native-work`.
- Accept valid UUID `status.sessionId` strings in `discoverNativeWork()` and add unit tests covering both orphaned `.tmp` files and UUID session IDs.

---

## 9. Unhandled Rejections & Permanently Cached Rejected Promise

### How the Current Code Works

1. **`server/pi-management/auth-flows.ts:107-109`:** `flow.commitPrompt = state.prompt!.id` can throw synchronously **before** `await confirmation` attaches a `.catch()` handler to `confirmation`, creating an unhandled promise rejection that terminates Node.
2. **`server/pi-management/session-background.ts:43-48`:** `within(promise, ms)` races `promise` against a timeout without attaching `.catch(() => {})` to `promise`; if `promise` rejects after timeout, Node emits an unhandled rejection.
3. **`server/pi-worker/runs.ts:238` & `server/pi-adapter/runtime.ts:144`:** Abort handlers use `Promise.all(...)` instead of `Promise.allSettled(...)`, abandoning remaining aborts if the first rejects.
4. **`server/pi-management/ollama-cloud.ts:8-35`:** Memoizes the promise returned by `ollamaCloudConfiguration()` unconditionally — if the very first call fails transiently, the rejected promise remains **cached forever** until process restart.

### What Needs to Be Tightened

- In `auth-flows.ts`, validate `state.prompt?.id` before creating `confirmation` (or attach `confirmation.catch(() => {})` immediately).
- In `within()`, attach `promise.catch(() => {})` and always `clearTimeout(timer)` in `finally`.
- Replace `Promise.all` with `Promise.allSettled` in abort paths (`runs.ts:238`, `runtime.ts:144`).
- In `ollama-cloud.ts`, clear the cached promise inside `.catch()` so subsequent calls retry after transient failures.

---

## 10. `host-executor.mjs` & `runner.ts`: Grandchild FD Hangs, Concurrency Lockout & PID-Reuse `SIGKILL`

### How the Current Code Works

In `deploy/agent/host-executor.mjs:48-78` and `server/processes/runner.ts:21-43`:
1. Both resolve only on the child `'close'` event (waiting for stdio pipes to close), **not** `'exit'`. If a command spawns a detached/background grandchild (`setsid`, `nohup`, daemon) that inherits `stdout`/`stderr`, `'close'` **never fires** even after timeout kills the immediate child.
2. In `host-executor.mjs`, `running` is decremented only on `'close'` (and never decremented if `spawn()` throws synchronously). Two commands that leave a grandchild holding stdio open permanently lock `running >= 2`, returning `429 host_busy` for all future host actions forever.
3. `host-executor.mjs` runs `/bin/bash -lc` (login shell), sourcing arbitrary `/etc/profile` and `/root/.bash_profile` scripts on every execution.
4. `server/processes/runner.ts:41` sends `process.kill(-child.pid, 'SIGKILL')` **after** the child may already have exited and been reaped, creating a PID-reuse kill hazard; it also decodes stdout/stderr chunks independently without `StringDecoder`, corrupting multi-byte UTF-8 characters split across chunk boundaries.

### What Needs to Be Tightened

- Spawn in a dedicated process group (`detached: true`), track `exited` on `'exit'`, and on timeout kill the entire process group **only while `!exited`** (`process.kill(-child.pid, 'SIGKILL')`), then destroy stdio streams (`child.stdout?.destroy()`, `child.stderr?.destroy()`) after a short grace period (`250ms`) post-`'exit'` so inherited grandchild FDs cannot hang the runner.
- Wrap `spawn()` and lifecycle tracking in `host-executor.mjs` with an idempotent `release()` guard so `running` is always decremented exactly once (including if `spawn()` throws).
- Switch `host-executor.mjs` from `/bin/bash -lc` to `/bin/bash -c` with a fixed sanitized `PATH` (no login profile sourcing).
- Use `new StringDecoder('utf8')` in `runner.ts` for UTF-8-safe chunk accumulation.

---

## 11. `server/notifier/apns.ts`: Per-Push ES256 JWT Minting, Connection Churn & Unvalidated Inputs

### How the Current Code Works

In `server/notifier/apns.ts:9-52`:
- Every single push notification mints a brand-new ES256 JWT (`iat: now`) and opens a brand-new TLS HTTP/2 connection (`http2.connect`), then closes it immediately.
- Apple APNs enforces a strict rate limit: provider tokens must be refreshed **no more frequently than once every 20 minutes** and **no less than once every 60 minutes** — minting a new JWT on every push triggers `429 TooManyProviderTokenUpdates` and silently drops notifications.
- `deliver()` has no concurrency guard (overlapping ticks send duplicate pushes), and exported `sendAPNs()` does not validate device `token` hex format or `noticeId` header characters (CRLF injection risk in HTTP/2 `:path` / `apns-id`).

### What Needs to Be Tightened

- Cache the signed ES256 JWT for **45 minutes** (refreshing lazily when `now - mintedAt >= 45 * 60_000`) keyed by `(teamId, keyId)`.
- Reuse a persistent HTTP/2 session per APNs host with idle close (`60s`) and clean reconnect on `'goaway'` / `'error'`.
- Serialize `deliver()` with a `delivering` guard and strictly validate `token` (`/^[a-fA-F0-9]{64,200}$/`) and `noticeId` (UUID format) before sending.

---

## 12. Verification & Acceptance Criteria

- [ ] New unit tests cover every bug above:
  - `SessionBackground.drain()` resolves within its deadline and releases the session when a child hangs or `unknown === true`.
  - Outbox with 25 skipped `task.steer` rows still dispatches row #26 (`action.dispatch`); a poison JSON row is quarantined without blocking row #2.
  - `Scheduler.tick()` continues executing Automation B when Automation A throws.
  - `Tasks.recover()` boots cleanly into a safe paused/degraded state on an expired `maintenance_checkpoint` instead of crashing.
  - `LiveFeed.serve()` handles snapshot errors before writing headers and survives transient poll failures without uncaught exceptions.
  - `RemotePiRuntime` recovers cleanly from `needsAttention` once worker confirms idle.
  - `PiProfile` reclaims stale dead-PID locks, commits `auth.json` before `models.json`, and rejects >4 MB files via `fstat` before reading.
  - `SessionWorkJournal` ignores orphaned `*.tmp` files and accepts UUID `sessionId`s.
  - `ollamaCloudConfiguration()` retries after an initial rejection.
  - `host-executor` and `runner.ts` resolve promptly even when a subprocess spawns a `sleep 60` grandchild holding stdout open, without leaking `running` or corrupting split UTF-8.
  - `apns.ts` reuses the cached JWT across multiple sends within 45 minutes and rejects malformed tokens.
- [ ] `npm run build` and all server tests pass with zero unhandled rejections and zero hangs.
