# Tier 1 — Spec 02: Fix v2 Updater Concurrency, Rollback Safety, Soft-Drain, Upload Races & Migration (P-06)

- **Tier / Priority:** Tier 1 — P0 (Critical Production-Readiness Blocker)
- **Category:** Production Readiness / Self-Update Reliability & Data Safety
- **Findings Covered:** P-06
- **Affected Files:**
  - `deploy/environment/outpost-ctl.mjs` (lines 208–290, 326–335, 458–482, 555, 592–610, 923–970, 994–1056, 1061–1145)
  - `deploy/environment/host_install.py` (lines 867, 935)
  - `server/environment/maintenance.ts` (lines 10–30)
  - `server/gateway/coordinator.ts` (line 75)
  - `server/environment/updater.ts` (lines 146–206)
  - `server/gateway/http.ts` (lines 79–103)
  - `deploy/environment/migrate_v2_updater.py` (lines 69–120, 363, 509)

---

## Overview

The v2 self-updater architecture (`ServerUpdater` → Unix socket `outpost-updater.socket` → `outpost-ctl.mjs` → `Maintenance.startSoftDrain()` + systemd restart) contains **eight interacting reliability defects** that cause concurrent overlapping updates, mid-update `SIGKILL` corruption, unrecoverable soft-drain wedges, broken rollbacks, infinite restart loops, and root-owned SQLite WAL lockouts during migration.

---

## 1. `outpost-ctl.mjs`: Broken `Type=oneshot` Busy Check & Racy PID Lock

### How the Current Code Works

1. **Busy check (`deploy/environment/outpost-ctl.mjs:326, 1134-1139`):**
   `outpost-update.service` and `outpost-rollback.service` are defined with `Type=oneshot` (line 326). While a `Type=oneshot` unit is executing `ExecStart`, systemd reports its `ActiveState` as **`activating`** (not `active`).
   Yet `handleTrigger()` checks:
   ```js
   const active = exec('/usr/bin/systemctl', ['is-active', '--quiet', 'outpost-update.service'], { check: false, timeout: 5000 });
   const rbActive = exec('/usr/bin/systemctl', ['is-active', '--quiet', 'outpost-rollback.service'], { check: false, timeout: 5000 });
   if (active.status === 0 || rbActive.status === 0) {
     return { ok: false, error: 'update_in_progress' };
   }
   ```
   `systemctl is-active --quiet` returns exit code **`3`** for `activating`! Thus `active.status === 0` is **always `false`** while an update or rollback is actually running.

2. **PID-file lock (`deploy/environment/outpost-ctl.mjs:458-482`):**
   ```js
   const fd = openSync(lockPath, 'wx', 0o600);
   writeFileSync(fd, `${process.pid}\n`);
   closeSync(fd);
   ...
   let existingPid = 0;
   try { existingPid = Number(readFileSync(lockPath, 'utf8').trim()); } catch { /* ignore */ }
   if (isProcessAlive(existingPid)) {
     throw new Error(`Another update is already running (pid ${existingPid})`);
   }
   try { unlinkSync(lockPath); } catch { /* ignore */ }
   ```
   Between `openSync('wx')` (creating a 0-byte file) and `writeFileSync(fd, pid)` by Process A, a concurrent Process B reads `""` → `Number("") === 0` → `isProcessAlive(0)` is `false` → Process B **unlinks Process A's active lock** and both proceed simultaneously. Conversely, if Process A is `SIGKILL`ed (e.g., by `TimeoutStartSec`) and the kernel recycles its PID to any long-lived daemon, `isProcessAlive(existingPid)` stays `true` forever, permanently deadlocking all future updates.

### What Needs to Be Tightened

1. **Fix `handleTrigger()` busy detection:**
   - Query `systemctl show --property=ActiveState --value outpost-update.service outpost-rollback.service` and treat `active`, `activating`, `reloading`, or `deactivating` as `update_in_progress`.
   - Additionally check whether the kernel lock file (`/run/outpost-updater/update.lock`) is currently locked via non-blocking `flock -n` before returning `ok: true`.
2. **Replace PID-file locking with kernel `flock(2)`:**
   - Acquire an exclusive, kernel-managed advisory lock on `/run/outpost-updater/update.lock` (e.g., via `flock` wrapper / native `fs` lock or holding an open lock fd passed from `flock --nonblock /run/outpost-updater/update.lock` in the systemd `ExecStart`, plus in-process verification). Kernel locks are automatically released on `SIGKILL`, have zero `0-byte` race window, and are immune to PID reuse.

---

## 2. `outpost-ctl.mjs`: `TimeoutStartSec=300` Kills Active Updates Mid-Switch

### How the Current Code Works

- `outpost-update.service` sets `TimeoutStartSec=300` (`outpost-ctl.mjs:330`).
- Inside a single `apply()` run, `outpost-ctl` can spend:
  - Up to **320s** in `ensureSharedNode()` (`curl --max-time 180` + `tar` `120s`, lines 539–543)
  - Up to **600s** in `syncBrowserVenvIfNeeded()` (`uv sync` timeout `600_000ms`, line 592)
  - Up to **90s** in `softDrain()` + **90s** in `systemctl restart` + **60s** in `verifyHealth()` + **90s** in rollback restart.
- Similarly, `deploy/environment/migrate_v2_updater.py:509` sets `timeout=240` for operations that can exceed 4 minutes on slow hosts/networks.

### Why This Is a Production Blocker

Whenever a release bumps Node or `uv.lock` on a moderate connection, systemd sends **`SIGTERM` then `SIGKILL` at 300s**, potentially right in the middle of mutating `runtimes/`, systemd units, or `current` symlink — bypassing the `catch` rollback block entirely and leaving the server broken.

### What Needs to Be Tightened

- Increase `TimeoutStartSec=900` (15 minutes) in `outpost-update.service` and `TimeoutStartSec=300` in `outpost-rollback.service`, and set `KillMode=process` or ensure clean signal handling (`SIGTERM` triggers orderly abort/rollback before exit).
- Increase `migrate_v2_updater.py:509` timeout to match (`900`s for install/sync phases).

---

## 3. `outpost-ctl.mjs`: Partial-Upgrade Mutation Before Switch & Rollback Bricking

### How the Current Code Works

Trace failure paths in `apply()` (`lines 555, 606-610, 923-970, 994-1056`) and `rollback()` (`lines 1061-1123`):

1. **Mutating live runtimes before `switched = true`:**
   - `ensureSharedNode()` (`line 555`) immediately flips `/opt/outpost-native/runtimes/node` to the new Node version before `softDrain` or `switched = true`.
   - `syncBrowserVenvIfNeeded()` (`lines 606-610`) replaces `/opt/outpost-native/runtimes/browser-venv` and immediately deletes `backupVenv` on line 610! If the update fails before or after switch, the previous release is left running against an incompatible `browser-venv` or Node runtime.
2. **Mutating `coordinator.env` & systemd units before `switched = true` (`line 944`):**
   - `ensureUnitsMatchRelease(releaseDir, installation)` rewrites unit files and `coordinator.env` on line 944, **before** `switched = true` on line 945. If `ensureUnitsMatchRelease` fails halfway, `switched` is still `false`, so the `catch` block does **not** roll back the mutated units/env.
3. **Same-release re-deploy restoration bug (`lines 924-928, 1043-1045`):**
   - On re-deploying the same `releaseId`, line 926 moves the live `releaseDir` to `replacedBackup` and line 928 moves `stagingDir` into `releaseDir`.
   - If a pre-switch failure occurs (e.g. `softDrain` or `ensureUnitsMatchRelease` throws), `switched` is `false` and `existsSync(releaseDir)` is **`true`** (holding the unverified new directory!). Line 1043 checks:
     ```js
     if (replacedBackup && releaseDir && !existsSync(releaseDir)) {
       renameSync(replacedBackup, releaseDir);
     }
     ```
     Because `existsSync(releaseDir)` is `true`, `replacedBackup` is **never restored** and the live `current` symlink now points at the unverified failed release!
4. **Manual `rollback()` never reverts on failed health check (`lines 1086-1120`):**
   - `rollback()` rewrites units, flips `current`, restarts services, and calls `verifyHealth(previous, units)`. If `verifyHealth` fails, the `catch` block only writes `state: 'failed'` — leaving the server down on the broken `previous` release instead of automatically restoring `currDir`.
5. **`pruneReleases()` can delete `previousLink`'s target (`line 970`):**
   - `pruneReleases([targetReleaseId, oldRelease])` does not include `previousReleaseId()` in the keep set. During a same-release re-deploy (`targetReleaseId === oldRelease`), `previousLink` points to an older release that `pruneReleases` can delete, breaking `rollback()`.
6. **Stale updater units after `selfUpdateCtl` (`line 968`):**
   - `selfUpdateCtl(releaseDir)` updates `/usr/local/sbin/outpost-ctl` but never refreshes `outpost-updater.socket` / `outpost-update.service` / `outpost-rollback.service` via `renderUpdaterUnits` + `daemon-reload`.
7. **Infinite systemd crash loop & orphaned socket on failed install (`outpost-ctl.mjs:208-290`, `host_install.py:867, 935`):**
   - Services set `Restart=on-failure` and `RestartSec=3` with systemd's default `StartLimitBurst=5` / `StartLimitIntervalSec=10s`. Because 5 restarts × 3s = **15s > 10s**, the burst limit is **never reached**, causing an infinite crash-restart loop forever.
   - `host_install.py:867, 935` enables `outpost-updater.socket` without disabling/removing it in rollback/failure cleanup and without including updater units in `preflight()` or `systemd-analyze verify`.

### What Needs to Be Tightened

1. **Versioned, immutable runtime pointers:**
   - Keep `runtimes/node-<version>` and `runtimes/browser-venv-<lockSha12>` immutable; only update the `runtimes/node` and `runtimes/browser-venv` symlinks **together** with `current` during the atomic switch phase, recording `oldNodeTarget` and `oldVenvTarget` so rollback restores them cleanly. Prune unreferenced `browser-venv-*` / `node-*` directories only **after** commit succeeds.
2. **Snapshot & restore unit/env state:**
   - Set `switched = true` (or track `mutatedUnits = true`) **before** `ensureUnitsMatchRelease()`, and back up affected `/etc/systemd/system/outpost-native-*.service` and `/etc/outpost-native/coordinator.env` so any failure cleanly restores them + runs `systemctl daemon-reload`.
3. **Fix same-release pre-switch recovery:**
   - In the pre-switch `catch` path (`line 1043`), whenever `replacedBackup && releaseDir` exists, move the failed `releaseDir` aside/delete it and restore `replacedBackup → releaseDir` unconditionally.
4. **Auto-revert failed manual `rollback()`:**
   - If `verifyHealth(previous, units)` fails inside `rollback()` and `currDir` exists, automatically restore `currDir`, units, and restart so the server does not remain dead.
5. **Protect `previousLink` in `pruneReleases()`:**
   - Always pass `[targetReleaseId, oldRelease, previousReleaseId()].filter(Boolean)` as the protected keep list.
6. **Refresh updater units & bound restart loops:**
   - In `selfUpdateCtl()`, diff and atomically update updater unit files + `systemctl daemon-reload` when changed.
   - Set `StartLimitIntervalSec=120` and `StartLimitBurst=5` in `[Unit]` (with `RestartSec=3`) on coordinator/worker/host services so broken services hit `failed` cleanly rather than looping infinitely.
   - In `host_install.py`, validate updater units with `systemd-analyze verify` and disable/remove `outpost-updater.socket` on failed install cleanup.

---

## 4. `Maintenance.startSoftDrain()`: 500ms Error Storm, Permanent Wedge & False Idle

### How the Current Code Works

In `server/environment/maintenance.ts:10-30`:
```ts
export class Maintenance {
  private advancing = false;
  private softDraining = false;
  ...
  startSoftDrain() {
    this.softDraining = true;
    return { draining: true, idle: !this.active() };
  }
  status() {
    if (this.softDraining) return { state: 'draining' };
    return this.db.get('runtime_update', 'server')?.data ?? { state: 'idle' };
  }
  async advance() {
    if (this.advancing || !['draining', 'holding'].includes(String(this.status().state))) return;
    this.advancing = true;
    try {
      const value = this.status();
      await this.request(String(value.owner), { type: 'maintenance.prepare', operationId: value.operationId,
        expectedRelease: value.expectedRelease, target: value.target, sha256: value.sha256 });
    } finally { this.advancing = false; }
  }
```
And in `server/gateway/coordinator.ts:75`:
```ts
this.maintenance = new Maintenance(db, this.tasks, worker, () => this.jobs.size > 0 || this.managementWrites.size > 0);
```

### Why This Is a Production Blocker

1. **500ms `ZodError` storm during every v2 update:** `server/main.ts:96` calls `maintenance.advance()` every 500ms. When `softDraining` is `true`, `status()` returns `{ state: 'draining' }` with **no `owner`, `operationId`, `expectedRelease`, `target`, or `sha256`**. `advance()` unconditionally calls `this.request('undefined', { operationId: undefined, ... })`, which throws a `ZodError` twice per second into server logs for the entire duration of the drain.
2. **Permanent server wedge if `outpost-ctl` fails pre-restart:** `softDraining` is set to `true` with **no TTL and no cancel endpoint**. If `outpost-ctl` aborts after calling `/internal/drain` (e.g., unit validation fails or operator cancels), the coordinator stays permanently locked in `holding === true`, rejecting all new tasks and logins until manually restarted.
3. **False `idle: true` mid-execution:** `coordinator.ts:75` only checks `this.jobs.size > 0 || this.managementWrites.size > 0`. It completely ignores active Pi worker runs (`activeRuns` / `runtimeJobs`), in-flight `Gate` host/browser actions, and active browser human-takeover sessions! Thus `startSoftDrain()` immediately returns `{ draining: true, idle: true }`, causing `outpost-ctl` to `systemctl restart` right in the middle of active tool executions and corrupting user tasks.

### What Needs to Be Tightened

1. **Guard `advance()` against `softDraining` (`server/environment/maintenance.ts`):**
   - Return immediately from `advance()` when `this.softDraining` is active (soft drain is purely in-memory and never drives legacy `maintenance.prepare` SQLite state).
2. **Add automatic TTL + explicit `cancelSoftDrain()` (`server/environment/maintenance.ts`, `server/main.ts`, `deploy/environment/outpost-ctl.mjs`):**
   - Store `private softDrainUntil = 0;` instead of a bare boolean. `startSoftDrain(ttlMs = 120_000)` sets `softDrainUntil = Date.now() + Math.min(ttlMs, 300_000)`.
   - `get isSoftDraining()` checks `Date.now() < this.softDrainUntil`.
   - Expose `POST /internal/drain/cancel` (authenticated with the dedicated drain token from `tier-2-01`) and have `outpost-ctl.mjs` call it in its pre-switch `catch` block so aborted updates immediately un-drain the coordinator.
3. **Accurate `active()` predicate (`server/gateway/coordinator.ts:75`):**
   - Include **all** in-flight work:
     ```ts
     () => this.jobs.size > 0
       || this.managementWrites.size > 0
       || this.activeRuns.size > 0
       || Array.from(this.gates.values()).some(g => g.hasInFlight())
       || Array.from(this.runtimes.values()).some(r => r.isActive())
     ```

---

## 5. `ServerUpdater.stageAndApply()` & `http.ts`: Concurrent Upload Races & Stream Cleanup Bugs

### How the Current Code Works

In `server/environment/updater.ts:146-205` and `server/gateway/http.ts:79-103`:
```ts
const partTar = join(this.updateDir, `incoming.${Date.now()}.tar.gz.part`);
const finalTar = join(this.updateDir, 'incoming.tar.gz');
const finalJson = join(this.updateDir, 'incoming.json');
const tempJson = join(this.updateDir, `incoming.${Date.now()}.json.part`);
...
req.on('aborted', () => fail(new Fault('upload_aborted', ..., 400)));
req.on('data', (chunk: Buffer) => {
  if (totalBytes > MAX_UPLOAD_BYTES) {
    req.destroy();
    fail(new Fault('payload_too_large', ..., 413));
    return;
  }
...
renameSync(partTar, finalTar);
renameSync(tempJson, finalJson);
```

### Why This Is a Production Blocker

1. **No in-process mutex & `Date.now()` filename collision:** Two simultaneous `POST /v2/update/apply` requests within the same millisecond collide on `incoming.${Date.now()}.tar.gz.part`, or interleave `renameSync(partTar, finalTar)` and `renameSync(tempJson, finalJson)` so `incoming.tar.gz` comes from Upload A and `incoming.json` comes from Upload B — or worse, overwrite `incoming.tar.gz` while `outpost-ctl` is reading it!
2. **Wastes 256 MiB upload before checking running state & leaves stale `incoming.*`:** Doesn't check `this.status().state === 'running'` before accepting a 256 MiB body, and doesn't remove `finalTar`/`finalJson` when `triggerUpdaterSocket` refuses (`409` or `502`).
3. **Stream/timeout defects:**
   - `req.setTimeout(300_000)` in `http.ts:82` registers **no `'timeout'` event listener**, so stalled uploads never abort.
   - Uses deprecated `'aborted'` without handling `'close'` when `!req.complete`.
   - `req.destroy()` on `> MAX_UPLOAD_BYTES` immediately resets the TCP socket before the HTTP handler can flush the `413` JSON response.
   - `catch` calls `rmSync(partTar)` synchronously before `out.destroy()` emits `'close'`, racing with open file handles.

### What Needs to Be Tightened

1. **Serialize `stageAndApply()` with an in-memory `private staging = false` lock** (returning `409 update_in_progress` immediately if `this.staging` is `true` or `this.status().state === 'running'`).
2. **Use `randomUUID()`** for `.part` staging filenames (with `flags: 'wx'`, `mode: 0o600`).
3. **Handle stream termination cleanly:**
   - Attach a `'timeout'` handler on `req` that fails with `408 upload_timeout`.
   - Handle `req.on('close', () => { if (!req.complete) fail(new Fault('upload_aborted', ..., 400)); })`.
   - On `totalBytes > MAX_UPLOAD_BYTES`, call `req.pause()` (not `req.destroy()`), await `out` close, unlink temp files, and let `http.ts` send the `413` response with `Connection: close`.
   - Clean up `finalTar` and `finalJson` if `triggerUpdaterSocket()` returns `!reply.ok` (unless `reply.error === 'update_in_progress'`, in which case we should never have touched `finalTar`/`finalJson` because of the pre-check + lock).

---

## 6. `migrate_v2_updater.py`: Live Root SQLite Access & Unprotected `os.chown`

### How the Current Code Works

In `deploy/environment/migrate_v2_updater.py:69-120, 363`:
- `clear_legacy_maintenance_holds(db_path)` opens `/var/lib/outpost-native/coordinator/ledger.sqlite` **as `root`** while `outpost-native-coordinator.service` is still running (`line 363` runs before stopping services).
- `os.chown(target, st.st_uid, st.st_gid)` for `''`, `'-wal'`, `'-shm'` sits **outside** the `try/finally` block (`lines 116-119`).

### Why This Is a Production Blocker

If `sqlite3.connect()` creates `-wal` or `-shm` as `root:root` (`0644`) and any exception occurs before line 116 (e.g., `SQLITE_BUSY` after 5s timeout while coordinator holds a write lock), `finally: con.close()` runs and exits **without chowning `-wal`/`-shm` back to `outpost-coord`**. The running coordinator immediately crashes with `SQLITE_READONLY` and cannot restart.

### What Needs to Be Tightened

1. **Stop `outpost-native-coordinator.service` before modifying `ledger.sqlite`**, OR run `clear_legacy_maintenance_holds` dropped to the `outpost-coord` UID/GID (via `setresgid`/`setresuid` in a subprocess).
2. **Always place ownership restoration inside `finally`** (or eliminate root DB access entirely by executing as `outpost-coord`), and never leave `-wal`/`-shm` owned by `root`.

---

## 7. Verification & Acceptance Criteria

- [ ] `node --test deploy/environment/outpost-ctl.test.mjs` includes new regression tests proving:
  - `handleTrigger()` returns `update_in_progress` when `ActiveState=activating` (`Type=oneshot`).
  - Concurrent `apply()` invocations cannot break the `flock` lock.
  - Pre-switch failure on a same-release re-deploy restores `replacedBackup` into `releaseDir`.
  - Failed manual `rollback()` automatically restores the previously running release.
  - `pruneReleases()` never deletes the `previous` symlink target.
- [ ] Server unit tests verify:
  - `Maintenance.startSoftDrain()` does not trigger `ZodError` in `advance()`, expires after TTL, and clears on `cancelSoftDrain()`.
  - `coordinator` `active()` returns `true` during active Pi runs and in-flight Gate actions.
  - Concurrent `stageAndApply()` requests return `409`, oversized uploads return clean `413`, and stalled uploads time out cleanly.
- [ ] `python3 -m unittest discover -s deploy/environment -p 'test_*.py'` verifies `clear_legacy_maintenance_holds` never leaves root-owned `-wal`/`-shm` files even on simulated SQLite error.
