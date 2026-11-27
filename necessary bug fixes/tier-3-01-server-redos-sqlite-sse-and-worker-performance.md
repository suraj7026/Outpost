# Tier 3 — Spec 01: Fix Server ReDoS, SQLite/SSE Bottlenecks, Sync Disk Polls & Deploy/Scheduler Performance (F-01, F-02, F-04, F-07)

- **Tier / Priority:** Tier 3 — P2 (High Performance & Scalability)
- **Category:** Performance & Availability (Event-Loop Blocking, DB Scaling, I/O & Memory Efficiency)
- **Findings Covered:** F-01, F-02, F-04, F-07 (Server, Deploy & Scheduler)
- **Affected Files:**
  - `server/pi-adapter/subagent-privacy.ts` (line 21)
  - `server/policy/migration.ts` (lines 19–33)
  - `server/core/ledger.ts` (lines 31–39, 77–87)
  - `server/gateway/coordinator.ts` (lines 56, 143–157, 435, 481–525)
  - `server/scheduler/scheduler.ts` (lines 82–117, 135–148) & `server/scheduler/calendar.ts` (lines 113–146)
  - `server/main.ts` (line 79) & `server/gateway/live.ts` (lines 70–79)
  - `server/pi-management/session-background.ts` (lines 150–160, 286–367) & `server/pi-adapter/subagent-runs.ts` (lines 35–47, 246–249)
  - `deploy/environment/outpost-ctl.mjs` (lines 119–123), `deploy/environment/host_install.py` (lines 279–295), `scripts/sign-releases.mjs` (lines 128–169), `deploy/environment/common.py` (lines 53–60)
  - `desktop/src-tauri/src/setup_restart_helper.py` (lines 454, 549–576, 924–966, 2102–2331)

---

## 1. F-01: Quadratic ReDoS Freezing Event Loop in `SubagentPrivacy.text()`

### How the Current Code Works

In `server/pi-adapter/subagent-privacy.ts:21`:
```ts
.replace(
  /(["']?(?:authorization|[a-z0-9_-]*(?:api[_-]?key|token|password|passwd|secret|cookie|credential|signature|thinking|reasoning|system[_-]?prompt|capability|controlInbox|session(?:File|Path|Root|Dir|Id)|asyncDir|transcriptPath|artifactPaths|environment|headers)[a-z0-9_-]*|env)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{\["'][\s\S]*|[^\s,;}]+)/gi,
  '$1[redacted]',
)
```
Look at `[a-z0-9_-]*(?:api[_-]?key|token|...)[a-z0-9_-]*` without a leading word boundary (`\b` / non-identifier anchor). On any long alphanumeric string that does **not** contain one of the keywords (e.g., base64 data, minified JS, webpack bundle text, long hex/UUID logs, or deliberate untrusted subagent output), the regex engine tries starting `[a-z0-9_-]*` at index `0`, scans all $N$ characters, fails to find a keyword, backtracks to index `1`, scans $N-1$ characters, and so on — **$O(N^2)$ catastrophic backtracking**!

### Empirically Verified Benchmark

Measured live with Node on `server/pi-adapter/subagent-privacy.ts`:
- `new SubagentPrivacy().text('a'.repeat(30000))` → **2,271.4 ms** (2.27 seconds blocking the entire Node.js event loop on a single 30 KB string!)
- At the allowed `65,536`-character cap (`line 14`), runtime exceeds **~10.3 seconds** per call! Because `arguments()` (`lines 30-52`) calls `text()` up to 256 times, one hostile or base64-heavy subagent payload can freeze the worker or coordinator for **minutes**, triggering health-check failures and timeouts.

### What Needs to Be Tightened

- Eliminate the unbounded leading `[a-z0-9_-]*` backtracking by anchoring the identifier start with `(?<![A-Za-z0-9_-])` (or `\b`) and scanning identifier tokens linearly (or performing a two-step match: match `(["']?[A-Za-z0-9_-]{1,128}["']?\s*[:=]\s*)` bounded to 128-char keys, then check `privateKey.test(key)` in the replacer callback!).
- Using a bounded replacer callback guarantees strictly **$O(N)$ linear time** (`< 2 ms` even on 65,536 `'a'`s) with identical redaction semantics:
  ```ts
  const KEY_VALUE_RE = /(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]{1,128})\1(\s*[:=]\s*)(?:"(?:\\.|[^"\\]){0,8192}"|'(?:\\.|[^'\\]){0,8192}'|[{\[]|[^\s,;}]+)/gi;
  ```
  (If the value starts with `{` or `[`, redact to end of block/line bounded linearly without greedy `[\s\S]*` backtracking.)

---

## 2. F-02: SQLite Write-Lock Thrash, Full-Table Scans, 50ms SSE Polling & Memory Leaks

### How the Current Code Works

1. **`expireDueApprovals(db)` (`server/policy/migration.ts:19-33`):**
   - Runs **every 500ms** on the coordinator!
   - Opens a `BEGIN IMMEDIATE` SQLite write transaction even when zero approvals exist (`line 20`), loads **every `'action'` row ever created** (`db.list<Action>('action')`, `line 21`), deserializes JSON for every row, and for each expired action runs an **$O(N^2)$ inner `db.list<Action>('action')`** (`line 28`)!
2. **`Scheduler.tick()` (`server/scheduler/scheduler.ts:135-148`) & `main.ts:79`:**
   - Also opens a `BEGIN IMMEDIATE` write transaction every 500ms, scans all `'automation'` records with N+1 `db.get` calls, and `main.ts:79` scans the entire `'inbox'` table on every tick.
3. **Missing SQLite indexes & uncached prepared statements (`server/core/ledger.ts:31-39, 77-87`):**
   - `ledger.ts` compiles fresh `db.prepare(...)` statements on every call and lacks indexes on `outbox(state, id)` and JSON-extracted hot predicates (`action.state`, `queue_item.taskId`, `inbox.state`).
4. **20 Hz SQLite polling per connected SSE client (`server/gateway/live.ts:70-79`):**
   - Each connected SSE client runs a `50ms` `setInterval` executing **3 SQLite queries** (`60 queries/sec` per open desktop window even when idle!).
5. **Unbounded `gates` / `runtimes` memory leak & snapshot disconnect storm (`server/gateway/coordinator.ts:56, 143-157, 435, 481-525`):**
   - `this.gates` and `this.runtimes` Maps are only cleaned up when a task reaches `'cancelled'`. Because completed tasks finish in `'verifying'` or `'completed'`, every finished task leaks its `Gate` and `PiRuntime` objects in RAM forever!
   - `queue_item` queries scan the entire table on every operation.
   - When a growing database's initial SSE snapshot crosses `2 MiB`, `live.ts` aborts/disconnects clients, triggering immediate client reconnect storms that repeatedly allocate `2 MiB+` snapshots.

### What Needs to Be Tightened

1. **Add targeted SQLite indexes & statement cache (`server/core/ledger.ts`):**
   - Add indexes on `outbox (state, topic, id)` and generated/expression indexes (SQLite 3.9+):
     - `CREATE INDEX IF NOT EXISTS idx_records_action_state ON records (json_extract(data, '$.state'), json_extract(data, '$.expiresAt')) WHERE kind = 'action';`
     - `CREATE INDEX IF NOT EXISTS idx_records_queue_task ON records (json_extract(data, '$.taskId'), json_extract(data, '$.state')) WHERE kind = 'queue_item';`
     - `CREATE INDEX IF NOT EXISTS idx_records_inbox_state ON records (json_extract(data, '$.state')) WHERE kind = 'inbox';`
   - Cache prepared statements on the `Ledger` instance.
2. **Eliminate 500ms write-lock scans:**
   - Track the earliest pending approval `nextApprovalExpiryAt` and earliest automation `nextScheduleDueAt` in memory (updated via `Ledger` write hooks). Skip `expireDueApprovals()` and `Scheduler.tick()` completely (`0` SQLite queries, `0` write locks!) when `Date.now() < nextDueAt`.
   - Inside `expireDueApprovals()`, query only `WHERE kind='action' AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.expiresAt') <= ?` — eliminating both full scans and the $O(N^2)$ inner loop.
3. **Replace 50ms SSE polling with `Ledger.onChange` event notifications (`server/gateway/live.ts`):**
   - Push new events to subscribed SSE clients reactively when `db.onChange` fires (coalesced with a short `16–50ms` batch timer), keeping only a lightweight 15-second keepalive heartbeat when idle → drops idle SSE DB queries from **60/sec per client to 0/sec**.
4. **Evict idle `gates` / `runtimes` & paginate/stream snapshots (`server/gateway/coordinator.ts`):**
   - Evict inactive `Gate` and `PiRuntime` entries when tasks enter terminal/idle states (`completed`, `cancelled`, `paused`, `verifying` with no active run) or via an LRU TTL reaper (recreating lazily if resumed).
   - Stream/chunk initial snapshots in `live.ts` (e.g., batches of 500 records per SSE `snapshot_chunk` frame) or raise/bound snapshot payloads cleanly so large histories never enter reconnect storms.

---

## 3. F-04: 20 Hz / 1 Hz Synchronous Filesystem Scans in `SessionBackground` & `SubagentRuns`

### How the Current Code Works

- `server/pi-management/session-background.ts:150-160, 286-367`: Polls every **50ms (20 Hz)** using synchronous `readdirSync`/`statSync`/`readFileSync` across **every historical run directory** on disk!
- `server/pi-adapter/subagent-runs.ts:35-47, 246-249`: Polls every **1s** synchronously across **all** subagent run directories — including runs that already reached terminal states (`completed`/`failed`/`cancelled`) — and accumulates entries in unbounded `Map`s without eviction.

### What Needs to Be Tightened

- Track terminal run IDs in a bounded `completedRuns` LRU set so terminal directories are **never re-stat/re-read** on disk.
- Switch active run discovery from 50ms sync polling to `fs.watch` (with a fallback async `fs.promises.readdir` sweep at `1000ms` only while active runs exist, and `0` sweeps when idle).
- Prune terminal entries from `SubagentRuns` in-memory `Map`s (retaining only active runs + recent bounded metadata).

---

## 4. F-07 (Server / Deploy / Scheduler): Whole-Archive RAM Buffering, `BoundedLog` $O(N^2)$, `mountinfo` Reparsing & Calendar Wall-Scan

### How the Current Code Works

1. **Whole-archive RAM buffering (`outpost-ctl.mjs:119-123`, `host_install.py:279-295`, `sign-releases.mjs:128-169`):**
   - Computes SHA-256 by calling `readFileSync(tarballPath)` / `Path.read_bytes()` on the entire release tarball (currently 31.3 MiB, allowed up to 256 MiB → 256–512 MiB peak RSS spikes on small 1 GB Linux VMs!).
2. **`BoundedLog.append` $O(N^2)$ unbuffered rewrite (`deploy/environment/common.py:53-60`):**
   - Re-reads, truncates, and rewrites the entire log file on **every chunk** once the cap is reached, causing quadratic disk I/O during verbose `apt-get`/`npm ci`/`uv sync` runs.
3. **`setup_restart_helper.py` uncached `/proc/self/mountinfo` + double decompression + missing container fstypes (`lines 454, 549-576, 924-966, 2102-2331`):**
   - Re-reads and re-parses `/proc/self/mountinfo` **twice per inode** across 3 full `/` walks (tens of thousands of redundant `/proc` reads!).
   - Decompresses the 31.3 MiB gzip tarball twice (once to inspect, once to extract).
   - Missing `overlay`, `cgroup2`, `zfs`, `btrfs` in pseudo/known fstype checks causes false warnings or slow walks on Docker/K8s/ZFS hosts.
4. **Calendar cron ±24h wall-clock scan inside SQLite write lock (`server/scheduler/calendar.ts:113-146`, `server/scheduler/scheduler.ts:82-117`):**
   - Computes next fire time by brute-forcing minute-by-minute across ±24 hours (`2,880` to `90,000` `Intl.DateTimeFormat` timezone polyfill conversions) **while holding the SQLite write lock**!

### What Needs to Be Tightened

- **Streaming SHA-256:** Replace `readFileSync` / `read_bytes()` with 64 KiB chunked streaming hashers (`createReadStream` / `open(..., 'rb')` + `hashlib.file_digest` in Python 3.11+) across `outpost-ctl.mjs`, `host_install.py`, and `sign-releases.mjs`.
- **Ring/chunked `BoundedLog`:** Keep an in-memory tail ring buffer (`collections.deque` of bounded bytes) and flush periodically (or rotate between 2 fixed-size files `log.0`/`log.1` instead of rewriting the whole file on every chunk).
- **`setup_restart_helper.py`:** Parse `/proc/self/mountinfo` **once** into a `dev_id -> mount` map; recognize `overlay`, `cgroup2`, `zfs`, `btrfs`; validate and extract in a single streaming `tarfile` pass into a temp staging dir (deleted on failure).
- **Direct calendar-field jump (`calendar.ts`):** Advance directly to the next matching month → day → hour → minute using binary search / field jumps (max ~50 `Intl` calls instead of 90,000), cache `Intl.DateTimeFormat` instances per timezone, and compute schedules **before** acquiring the SQLite write transaction.

---

## 5. Verification & Acceptance Criteria

- [ ] **F-01 Benchmark test:** `new SubagentPrivacy().text('a'.repeat(65536))` completes in **`< 10 ms`** (down from ~10,300 ms), while preserving all existing redaction tests.
- [ ] **F-02 Benchmark test:** With 1,000 historical `action` records and 2 idle SSE clients, 10 seconds of idle server time executes **`0`** SQLite write transactions and **`< 5`** total read queries; finished tasks evict `gates`/`runtimes`.
- [ ] **F-04 Test:** Idle `SessionBackground` and `SubagentRuns` perform zero synchronous `readdirSync` calls per second, and terminal runs are never re-read.
- [ ] **F-07 Tests:** Streaming SHA-256 uses `< 1 MiB` buffer; `previewCalendar` computes any DST-crossing cron expression in `< 2 ms` outside SQLite transactions; `setup_restart_helper.py` parses `/proc/self/mountinfo` once.
