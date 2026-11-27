# Tier 4 — Spec 01: Server, Pi Worker, Cryptography & Release Tooling Medium Tightening

- **Tier / Priority:** Tier 4 — P2 (Medium Defense-in-Depth & Production Polish)
- **Category:** Security, Reliability & Operational Hygiene (Server & Scripts)
- **Affected Files:**
  - `server/main.ts` (lines 48, 72–89, 108–114), `server/pi-worker/main.ts` (lines 36, 45–48)
  - `server/core/ledger.ts` (lines 37, 46–69, 132–153)
  - `server/gateway/coordinator.ts` (lines 470–479, 504–511, 574–576, 644–672), `server/tasks/tasks.ts` (lines 33–47, 65), `server/tasks/queue.ts` (lines 283–341), `server/policy/trust.ts` (line 244)
  - `server/environment/maintenance.ts` (lines 22–74)
  - `server/code/repository.ts` (lines 7–23)
  - `server/pi-worker/local.ts` (lines 15–18, 38), `server/pi-management/child-provider-bootstrap.ts` (lines 13–72)
  - `server/pi-management/transfers.ts` (lines 26–160), `server/pi-management/receipts.ts` (lines 12, 25), `server/pi-management/providers.ts` (lines 26–153)
  - `server/research/web-url.ts` (lines 11–20), `server/research/web-research.ts` (lines 103–112), `server/research/web-cache.ts` (lines 16–58)
  - `deploy/environment/outpost-ctl.mjs` (lines 379–386, 445–456, 531–541, 719–727)
  - `deploy/agent/managed-pi.mjs` (lines 39–50), `scripts/sign-releases.mjs` (lines 22–63, 139–156), `scripts/package-host-release.mjs` (lines 31–63, 226–229)

---

## 1. Graceful Shutdown, `PORT` Validation & Scheduler Coalescing (`server/main.ts`, `server/pi-worker/main.ts`)

- **Current issues:**
  - `server.close()` waits indefinitely for open SSE/keep-alive sockets during `SIGTERM` (until systemd hits its timeout and sends `SIGKILL`), because `server.closeAllConnections()` is never called after closing `live` feeds.
  - `PORT` parsing does not validate `1..65535` integer bounds.
  - Double `SIGTERM`/`SIGINT` triggers concurrent shutdown runs (missing `shuttingDown` guard).
  - Rapid timer/event triggers queue overlapping scheduler ticks without coalescing (`schedulerQueued`).
  - If coordinator startup fails after spawning `localWorker`, `localWorker` is leaked as an orphan process; on shutdown, `main.ts` doesn't await `localWorker` exit.
- **Tightening:**
  - Validate `PORT` strictly as integer `1 <= port <= 65535`.
  - Add an idempotent `shuttingDown` guard; on shutdown, stop timers, close SSE (`live.close()`), call `server.close()`, close idle connections (`server.closeIdleConnections()`), wait up to 5s for active HTTP requests, then call `server.closeAllConnections()`.
  - Wrap `localWorker` creation in `try/catch` to kill it if startup fails, and await its exit (with `SIGKILL` escalation) during shutdown.
  - Coalesce concurrent `scheduler.tick()` triggers with a `schedulerRunning` / `schedulerQueued` pair.

---

## 2. `Ledger.transaction` Listener Isolation & Error Preservation (`server/core/ledger.ts:46-69`)

- **Current issues:**
  - `onChange` listeners run without per-listener `try/catch` — a throwing listener aborts remaining listeners and surfaces an error even though SQLite already committed.
  - In the `catch` path, if `ROLLBACK` throws (e.g., connection already closed or SQLite rolled back automatically), the rollback error overwrites and hides the original root cause!
- **Tightening:**
  - Execute each `onChange` listener inside its own `try/catch` after commit.
  - Wrap `ROLLBACK` in `try { this.db.exec('ROLLBACK'); } catch { /* preserve root error */ }` and rethrow the original error.

---

## 3. Coordinator, Task, Queue & Trust Edge-Case Hardening

- **`coordinator.ts:470-479, 504-511, 574-576, 644-672`:**
  - Wrap `runPi().catch(...)` error handling in `try/catch` so a DB error inside `.catch()` cannot become an unhandled rejection.
  - Sanitize all error text persisted to user-visible task/action records through `formatErrorForLog()` (never raw stack traces, local paths, or upstream headers).
  - Validate `modelRef` and construct the task `Gate` **before** committing `state = 'running'` so a bad model config never leaves a task stuck in `'running'`.
- **`tasks.ts:33-47` & `queue.ts:283-341`:**
  - On `task.pause`, retire any pending `task.steer` / `queue.steer` outbox rows for that task so stale steers don't execute unexpectedly upon later resume.
  - In `queue.dispatch()`, assert the item is still in `state === 'steering'` inside the commit transaction to prevent duplicate dispatch under race conditions.
- **`maintenance.ts:22-74` & `tasks.ts:65`:**
  - Serialize `advance()` and `request()` via a shared async queue/mutex so concurrent HTTP and timer ticks cannot interleave state transitions.
  - Transition ambiguous `maintenance_hold_unknown` failures to an explicit non-retried `'hold_unknown'` state instead of retrying indefinitely.
  - Do not run `retireLegacyApprovals()` when worker replies `{ ready: false }` (nothing was retired yet).
  - Include active `'subagent_run'` records when checking whether a task is currently streaming/active (`tasks.ts:65`).

---

## 4. `Repository` Git Hardening (`server/code/repository.ts:7-23`)

- **Current issue:** Executes `git` inside untrusted task workspaces without disabling hooks, fsmonitor, pager, or textconv filters — a malicious repo's `.git/config` can execute arbitrary code via `core.fsmonitor`, `diff.*.textconv`, or hooks! Also ignores `outputLimitReached`, returning truncated diffs as if complete.
- **Tightening:** Always prepend `['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.file.allow=never']` and pass `--no-textconv` on diff/show commands; check `!outputLimitReached` (returning explicit `truncated: true` or failing safely when truncated).

---

## 5. Worker Local IPC, Child Bootstrap & Transfer Cryptography

- **`server/pi-worker/local.ts:15-18, 38`:**
  - Pass `OUTPOST_PI_LOCAL_TOKEN` over Node's private IPC channel (`stdio: [..., 'ipc']`, `child.send(...)`) instead of `env` (preventing `/proc/<pid>/environ` exposure), and escalate `SIGTERM` → `SIGKILL` after 3s if the local worker ignores shutdown.
- **`server/pi-management/child-provider-bootstrap.ts:13-72`:**
  - Unlink `provider.mjs` and remove the temporary staging directory in `close()` (and on process exit).
  - Use `randomUUID()` instead of the secret `token` itself in the staging filename (filenames are visible via `readdir` / `/proc`).
  - `chmodSync(0o700)` the parent staging dir and use `timingSafeEqual` on token comparison.
- **`server/pi-management/transfers.ts:26-160` & `receipts.ts:12`:**
  - Zero raw X25519 shared-secret `Buffer`s (`shared.fill(0)`) immediately inside `finally` after HKDF key derivation.
  - Bind `sealed.publicKey` into both the HKDF `info` and AES-GCM AAD so ephemeral key substitution is cryptographically rejected.
  - Immediately burn/invalidate a one-time transfer ticket upon AES-GCM authentication failure (preventing brute-force/oracle retries).
  - Serialize `transfer.prepare` with a mutex and pre-create SQLite files (`receipts.ts:12`) with explicit `0600` mode (`openSync(..., 'a', 0o600)` before opening SQLite).

---

## 6. Web Research URL Filter, Request Coalescing & Cache Eviction

- **`server/research/web-url.ts:11-20`:** Currently blocks all of `2001::/16`, falsely rejecting legitimate public IPv6 hosts (e.g., `2001:4860::` Google, `2001:470::` HE). Narrow the blocklist to exact RFC special-use ranges: `2001:db8::/32` (documentation), `2001::/32` (Teredo), `2001:2::/48` (benchmarking), `2001:10::/28` (ORCHID), `2001:20::/28` (ORCHIDv2).
- **`server/research/web-research.ts:103-112`:** When Caller A and Caller B coalesce onto the same in-flight fetch, Caller A aborting cancels the shared `AbortController` and fails Caller B! Decouple the upstream `AbortController` so upstream is only aborted when **all** coalesced callers have aborted.
- **`server/research/web-cache.ts:16-58`:** Add bounded LRU eviction (`MAX_CACHE_ENTRIES`) and make `reserve()` non-destructive so failed/aborted reservations don't delete valid cached entries.

---

## 7. Bounded History/Tables, `outpost-ctl` Hardening & Release Tooling

- **Table/Log Bounding (`providers.ts:26-153`, `receipts.ts:25`, `ledger.ts:37, 132-153`, `outpost-ctl.mjs:379-386, 445-456, 531-541, 719-727`):**
  - Prune expired `startedLogins` and old `commands`/`receipts` rows during periodic maintenance.
  - Cap `history.log` in `outpost-ctl.mjs` (rotate at 1 MiB).
  - Include installed `releases` list in `status.json`, write `status.json` as `0640` (`root:outpost-coord`), and **exclude** root `outpost-native-host.service` journal output from `captureJournalTail()` (so root command stdout/stderr is never exposed to desktop clients!).
  - Enforce `--proto =https --proto-redir =https --max-filesize 268435456` on `curl` inside `outpost-ctl.mjs:539`.
- **`deploy/agent/managed-pi.mjs:39-50`:**
  - Reject blocked `pi` subcommands (`update`, `install`, `uninstall`, etc.) at **any** positional argument (even after global flags like `--dir`), strip `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS` from child env, and resolve both `.js` and `.ts` compiled/source entrypoints cleanly.
- **`scripts/sign-releases.mjs:22-63, 139-156` & `scripts/package-host-release.mjs:31-63, 226-229`:**
  - When storing publisher keys in macOS Keychain, pass `-T ""` (never `-A` / allow-all apps!) and open key/manifest files with `O_NOFOLLOW`.
  - Pass `--os=linux --cpu=x64` to `npm ci` when building Linux host releases on macOS Apple Silicon (ensuring native optional dependencies match Linux x64), pass `--no-xattrs --no-mac-metadata` to `tar` (preventing macOS `._*` AppleDouble files in Linux tarballs!), and prune old packaging cache directories.

---

## 8. Verification & Acceptance Criteria

- [ ] Unit tests verify `Ledger.transaction` preserves root errors and isolates listener exceptions; `Repository` passes safe `-c` git flags; `web-url.ts` permits `2001:4860:4860::8888` while blocking `2001:db8::1`; coalesced `web-research` requests survive one caller aborting.
- [ ] Unit tests verify `transfers.ts` binds `sealed.publicKey` in AAD/HKDF and burns tickets on auth failure; `child-provider-bootstrap.ts` deletes temp files on `close()` and omits secrets from filenames.
- [ ] `outpost-ctl.mjs` excludes `outpost-native-host.service` from `logTail`, enforces `curl --proto =https`, and caps `history.log`.
- [ ] `package-host-release.mjs` produces tarballs containing zero `._*` AppleDouble entries and matching Linux x64 platform binaries.
