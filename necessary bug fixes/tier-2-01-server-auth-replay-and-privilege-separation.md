# Tier 2 — Spec 01: Server Auth, Persistent Replay Protection, Privilege Separation & Deployment Hardening (S-13 – S-19)

- **Tier / Priority:** Tier 2 — P1 (High Security Hardening)
- **Category:** Security (Authentication, Anti-Replay, Privilege Separation, Anti-Downgrade & Infrastructure)
- **Findings Covered:** S-13, S-14, S-15, S-16, S-17, S-18, S-19
- **Affected Files:**
  - `server/gateway/coordinator.ts` (lines 220, 304–325, 340–368)
  - `server/gateway/http.ts` (lines 10–60, 70–78, 93–97, 128–156) & `server/browser/vnc-proxy.ts` (line 205)
  - `server/main.ts` (lines 41–46, 65)
  - `deploy/environment/outpost-ctl.mjs` (lines 146–181, 294–320, 792–805, 1157–1162)
  - `deploy/environment/migrate_v2_updater.py` (lines 50–58) & `deploy/environment/host_install.py` (lines 679–698, 760–784)
  - `scripts/migrate-server-updater.mjs` (lines 57–77) & `scripts/deploy-server.mjs` (lines 41, 55–67)
  - `deploy/agent/host-executor.mjs` (line 13), `deploy/agent/render-hosts.mjs` (lines 4–20), `deploy/agent/coordinator-patch.json` (lines 15–37), `deploy/agent/provider-worker-patch.mjs` (lines 8–35), `deploy/agent/install.sh` (lines 10–21), `deploy/agent/network.yaml` (lines 1–22)

---

## 1. S-13: Revoked / Compromised Device Self-Revocation DoS via `credential_leases`

### How the Current Code Works

In `server/gateway/coordinator.ts:304-306, 340-368`:
- Any paired device can start a provider login flow (`login.start`) and submit a failing `login.answer` (or cancel), which inserts/extends an active row in `credential_leases` (`expiresAt` TTL) for that device.
- `device.revoke` (`lines 304-306`) refuses to revoke **any** device that currently holds an active row in `credential_leases`.

### Why This Is a Security Risk

A compromised paired device can simply submit a failing `login.answer` once every few minutes to keep its `credential_leases` row permanently active, making it **impossible for the owner to revoke the compromised device** from another trusted device!

### What Needs to Be Tightened

- Allow `device.revoke` to succeed unconditionally regardless of active `credential_leases`: atomically delete/expire all `credential_leases` rows owned by the revoked `deviceId`, cancel any active auth flows owned by that `deviceId`, and immediately sever any active SSE streams and VNC sessions for that `deviceId` (see `tier-2-03`).
- Never extend a `credential_leases` TTL on a failed `login.answer`; release the lease on terminal failure.

---

## 2. S-14: Volatile In-Memory `ReplayCache`, FIFO Eviction, Symmetric Window & Legacy VNC Bypass

### How the Current Code Works

In `server/gateway/http.ts:10-60, 93-97, 128-156` and `server/browser/vnc-proxy.ts:205`:
```ts
export const REPLAY_WINDOW_MS = 300_000;
export const MAX_REPLAY_ENTRIES = 10_000;

export class ReplayCache {
  private entries = new Map<string, number>();
  ...
  private sweepHead(now: number, limit = 8) {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt > now) break;
      this.entries.delete(key);
      ...
    }
  }
  consume(key: string, expiresAt: number, now = Date.now()): boolean {
    ...
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      ...
      this.entries.delete(oldest);
    }
```
And lines 93 & 128:
```ts
requireThat(Math.abs(Date.now() - issuedAt) < REPLAY_WINDOW_MS, 'expired_request');
```
And `vnc-proxy.ts:205`:
```ts
if (url.pathname !== '/v2/browser/vnc' && url.pathname !== '/v1/browser/vnc') return false;
```

### Why This Is a Security Risk

1. **Wiped on server restart:** `ReplayCache` is purely in-memory. Because `/v2/update/apply` and `/v2/update/rollback` intentionally restart the coordinator within seconds, any captured signed request to `/v2/update/rollback`, `/v2/pair-device`, `/v2/agent`, or `/v2/browser` can be **replayed right after the restart** (still valid for up to 5 minutes!).
2. **FIFO eviction bypass:** Flooding 10,000 authenticated requests evicts unexpired sensitive replay entries (such as a recent `/v2/pair-device` or `/v2/update/rollback` signature) before `expiresAt`, enabling replay within the 5-minute window.
3. **Broken `sweepHead` on future `issuedAt`:** Because `Math.abs(Date.now() - issuedAt) < 300_000` allows `issuedAt` up to **5 minutes in the future** (making total validity **10 minutes**!), inserting one future-dated entry at the head of the `Map` causes `sweepHead` to `break` immediately on `expiresAt > now`, leaving expired entries trapped behind it.
4. **Legacy protocol downgrade on VNC:** `vnc-proxy.ts:205` accepts `/v1/browser/vnc` unconditionally without calling `coordinator.environment.requireProtocol(1)`, bypassing `OUTPOST_ALLOW_LEGACY_PROTOCOL=false`.

### What Needs to Be Tightened

1. **Persist `replay_cache` in SQLite (`Ledger`):**
   - Create table `replay_cache (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)` with index on `expires_at`.
   - Use `INSERT OR IGNORE INTO replay_cache (key, expires_at) VALUES (?, ?)` inside a transaction (pruning `WHERE expires_at <= ?` periodically); check `changes === 1`.
   - Reject with `429 replay_cache_full` instead of evicting unexpired entries if an abnormal spike hits a hard cap.
2. **Tighten clock-skew window:**
   - Replace symmetric `Math.abs(Date.now() - issuedAt) < 300_000` with asymmetric bounds: allow at most **30 seconds** future clock skew (`issuedAt <= now + 30_000`) and at most **5 minutes** past (`now - issuedAt <= 300_000`).
3. **Enforce protocol version on `/v1/browser/vnc`:**
   - Call `coordinator.environment.requireProtocol(url.pathname.startsWith('/v2/') ? 2 : 1)` inside `handleVncUpgrade()` so `/v1/browser/vnc` returns `426` when `OUTPOST_ALLOW_LEGACY_PROTOCOL=false`.

---

## 3. S-15: Idempotent `task.pause` Replay Re-Triggers Side Effects Outside `db.accept()`

### How the Current Code Works

In `server/gateway/coordinator.ts:220, 315-325`:
- When `task.pause` is received with an already-processed `commandId`, `db.accept()` recognizes it as an idempotent duplicate and skips state mutation — **but** the post-accept side effects (`resetSteering()`, `gate.stop()`, `runtime.abort()`) execute unconditionally **outside** the `if (accepted)` guard!

### Why This Is a Security Risk

Anyone holding a previously signed `task.pause` request (valid up to the replay window, and `/v2/commands` relies on `commandId` idempotency rather than `ReplayCache`) can replay it after the user resumes the task to repeatedly abort active runs and drop steering inputs.

### What Needs to Be Tightened

- Execute `resetSteering()`, `gate.stop()`, and `runtime.abort()` **only when `db.accept()` actually transitioned the task** (i.e., `newlyAccepted === true`), never on duplicate idempotent replays.

---

## 4. S-16: `/internal/drain` Reuses `workerToken` (Missing Privilege Separation)

### How the Current Code Works

In `server/main.ts:41-46, 65` and `server/gateway/http.ts:70-78`:
- `httpServer` accepts `internalToken: workerToken` — the exact same shared secret stored in `/etc/outpost-native/worker/worker-token` readable by the **`outpost-pi`** worker account!

### Why This Is a Security Risk

The entire point of splitting `outpost-pi` from `outpost-coord` is privilege separation: a compromised Pi worker (which executes model/extension code) must not be able to control coordinator lifecycle. Sharing `workerToken` allows `outpost-pi` to call `POST http://127.0.0.1:4518/internal/drain` and permanently halt admission of all new tasks and logins on the coordinator.

### What Needs to Be Tightened

- Mint a dedicated **`drain-token`** at `/etc/outpost-native/coordinator/drain-token` (`0600`, owned by `outpost-coord:outpost-coord`, readable by `root`/`outpost-ctl` and `outpost-coord`, **inaccessible** to `outpost-pi`).
- Pass `OUTPOST_DRAIN_TOKEN_FILE` to coordinator (`main.ts`) and read `coordinator/drain-token` inside `outpost-ctl.mjs` (`softDrain()` and `cancelSoftDrain()`). Never fall back to `worker-token`.

---

## 5. S-17: `outpost-ctl.mjs` Missing Anti-Downgrade & Compatibility Verification

### How the Current Code Works

In `deploy/environment/outpost-ctl.mjs:146-181, 792-805`:
- `verifySignature()` verifies the Ed25519 signature over `host-release.json` and checks `sha256` of `incoming.tar.gz`, but **never validates**:
  - Monotonic `sequence` (or `builtAt` / `minSequence`) against the currently installed release.
  - `schema`, `compatibility`, `protocolVersion`, or `runtimePinsSha256` fields.

### Why This Is a Security Risk

An attacker who intercepts or possesses any older legitimately signed release tarball (e.g., an earlier build with a known vulnerability in `outpost-ctl.mjs` or the server) can replay it via `/v2/update/apply` and **downgrade both the server and the root-privileged `/usr/local/sbin/outpost-ctl`** — even after security patches have been deployed!

### What Needs to Be Tightened

- Add a monotonically increasing integer `sequence` (and `minCtlVersion` / `schemaVersion: 2`) to `host-release.json` signed by the publisher key (`scripts/sign-releases.mjs`).
- Persist `installedSequence` in `/etc/outpost-native/installation.json` (root-owned `0644`).
- In `outpost-ctl.mjs` `apply()`, **reject** any incoming manifest where:
  - `manifest.schemaVersion !== 2` or `manifest.protocolVersion < 2`
  - `manifest.sequence < currentSequence` (unless invoked explicitly by local `root` CLI with `--allow-downgrade`, never via socket trigger!)
  - `manifest.runtimePinsSha256` does not match `sha256(extracted runtime-pins.json)`
- Permit explicit operator `rollback()` only to the locally cached `previous` release directory (not arbitrary network downgrades).

---

## 6. S-18: Updater Socket DoS, `.env` Mode Race, Unverified Chrome `.deb` & `/tmp` Deploy Races

### How the Current Code Works

1. **`outpost-ctl.mjs:294-320, 1157-1162`:**
   - `outpost-updater.socket` uses `Accept=yes` with `MaxConnections=64` (spawning up to 64 concurrent **root** Node.js processes) and `cli()` executes `const input = readFileSync(0, 'utf8')` with **no byte cap and no read timeout**. A compromised `outpost-coord` can send gigabytes without EOF to OOM the host as `root`.
2. **`deploy/environment/migrate_v2_updater.py:50-58`:**
   - `atomic_write()` writes secret `.env` files using default umask (`0644`) via `tmp.write_text(...)` and calls `os.chmod(tmp, 0o600)` **after** writing — creating a world-readable window exposing secrets to any local user.
3. **`deploy/environment/host_install.py:679-698, 760-784`:**
   - Downloads floating `https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb` via `wget` and installs it via `apt-get install -y` **without verifying GPG signature or pinned SHA-256** (supply-chain / MITM risk as `root`).
   - Stores `host-token` in `/etc/outpost-native/coordinator/host-token` owned by `outpost-coord` while the root `outpost-native-host.service` also reads it (allowing `outpost-coord` to replace it with a symlink/FIFO or alter permissions).
4. **`scripts/migrate-server-updater.mjs:57-77` & `scripts/deploy-server.mjs:41, 55-67`:**
   - Stage scripts into predictable `/tmp/outpost-migrate-*` / `/tmp/outpost-deploy-*` paths without `mktemp -d` (classic local symlink/pre-creation LPE race on multi-user hosts).
   - Invoke `ssh` and `scp` with `target` **without `--`**, permitting SSH option injection if `target` begins with `-` (e.g. `-oProxyCommand=...`).

### What Needs to Be Tightened

- **`outpost-ctl.mjs`:** Set `MaxConnections=4` and `TimeoutStartSec=10` on `outpost-updater@.service`; cap stdin read in `trigger` to **256 bytes** with a 2-second deadline (`readSync` loop or bounded stream) before closing.
- **`migrate_v2_updater.py`:** Create temp files with `os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)` so secret files are born `0600` from byte zero.
- **`host_install.py`:** Install Chrome via Google's official signed APT repository with a pinned GPG keyring (`/usr/share/keyrings/google-chrome.gpg` verified by SHA-256) instead of an unverified floating `.deb` URL; mirror `host-token` to `/etc/outpost-native/host/host-token` (`0600`, `root:root`) so the root service never reads from an `outpost-coord`-owned directory.
- **`migrate-server-updater.mjs` & `deploy-server.mjs`:** Create remote staging dirs via `mktemp -d` (`0700`), validate `target` does not start with `-`, and always pass `--` before `target` in `ssh`/`scp`.

---

## 7. S-19: Kubernetes / Host-Executor Deployment Hardening

### How the Current Code Works

Across `deploy/agent/host-executor.mjs:13`, `render-hosts.mjs:4-20`, `coordinator-patch.json:15-37`, `provider-worker-patch.mjs:8-35`, `install.sh:10-21`, and `network.yaml:1-22`:
1. `host-executor.mjs` listens on `0.0.0.0:4519` over **plaintext HTTP** while executing arbitrary commands as **`root`**.
2. `coordinator-patch.json` and `provider-worker-patch.mjs` inject `OUTPOST_HOST_TOKEN` and `OUTPOST_PI_WORKER_TOKEN` as **environment variables** while running with `hostPID: true` (leaking secrets via `/proc/<pid>/environ`).
3. Code is mounted from a mutable `ConfigMap` without a content-hash rollout annotation, and the image uses a mutable tag instead of a `@sha256:` digest.
4. The `workspace` read-write mount shares the same `home` volume as the read-only `/opt/outpost` mount, letting the container write to `/opt/outpost` through the RW mount path and completely defeating the read-only mount!

### What Needs to Be Tightened

- Bind `host-executor.mjs` to `127.0.0.1` by default; for cross-node Kubernetes deployments, require **mTLS** (client + server certificates verified against a dedicated cluster CA) and fail startup if listening on a non-loopback interface without TLS certificates configured.
- Deliver tokens via mounted `Secret` volume files (`0400`, `readOnly: true`), not environment variables, and remove `hostPID: true` where not strictly required.
- Separate the `workspace` PVC/volume from the `home` / `/opt/outpost` read-only code volume so no RW path aliases RO binaries.
- Pin container images by immutable `@sha256:` digest and add a `checksum/config` pod template annotation to trigger controlled rollouts on ConfigMap changes.

---

## 8. Verification & Acceptance Criteria

- [ ] **S-13:** Unit test confirms `device.revoke` succeeds even while target device holds an active `credential_leases` row, immediately deletes its leases, and rejects its next request.
- [ ] **S-14:** Unit tests confirm `ReplayCache` rejects replays **across a fresh `Ledger` / `httpServer` restart**, never evicts unexpired entries under load, rejects `issuedAt > now + 30_000`, and returns `426` on `/v1/browser/vnc` when `OUTPOST_ALLOW_LEGACY_PROTOCOL=false`.
- [ ] **S-15:** Replaying an already-accepted `task.pause` command after `task.resume` does NOT call `runtime.abort()` or `gate.stop()`.
- [ ] **S-16:** `POST /internal/drain` rejects `workerToken` with `401` and accepts only the dedicated `drain-token`.
- [ ] **S-17:** `outpost-ctl.mjs` rejects a validly signed older `sequence` manifest and a mismatched `runtimePinsSha256`.
- [ ] **S-18:** `outpost-ctl trigger` rejects `> 256` bytes without OOM; `migrate_v2_updater.py` creates `.env` with `0600` before writing; deploy scripts use `mktemp -d` and `--` before targets.
- [ ] **S-19:** `host-executor.mjs` refuses non-loopback bind without TLS config; K8s manifests mount distinct volumes and secret files with pinned image digests.
