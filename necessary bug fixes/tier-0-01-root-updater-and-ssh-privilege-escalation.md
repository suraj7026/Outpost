# Tier 0 — Spec 01: Fix Root Updater & SSH Bootstrap Privilege Escalations (S-01, S-02, S-03, S-04)

- **Tier / Priority:** Tier 0 — P0 (Stop-Ship Security)
- **Category:** Security (Local Privilege Escalation to `root`, Signature Verification Bypass, Arbitrary File Write/Read, Unsafe Tarball Extraction)
- **Findings Covered:** S-01, S-02, S-03, S-04
- **Affected Files:**
  - `deploy/environment/outpost-ctl.mjs` (lines 371–386, 445–456, 484–501, 792–805, 835–895, 920–922, 987–989)
  - `deploy/environment/host_install.py` (lines 735–737)
  - `deploy/environment/migrate_v2_updater.py` (lines 370–376, 465–488)
  - `server/environment/updater.ts` (lines 8, 84, 146–196)
  - `desktop/src-tauri/src/server_install.rs` (lines 106–111, 541–550, 602)
  - `desktop/src-tauri/src/server_setup.rs` (line 584)
  - `desktop/src-tauri/src/server_diagnostics.rs` (lines 531–533)
  - `desktop/src-tauri/src/server_restart.rs` (lines 26, 694)
  - `desktop/src-tauri/src/server_diagnostic_guide.rs` (line 69)

---

## 1. How the Current Code Works & Why It Is a Critical Security Risk

### Issue S-01: `outpost-coord` → `root` Local Privilege Escalation via Symlink/Hardlink TOCTOU Signature Bypass

**Current code:**
In `deploy/environment/host_install.py:735-737` (and `migrate_v2_updater.py:370-376`), the shared update directory is owned by the unprivileged `outpost-coord` user with mode `0755`:
```python
update_dir = DATA / 'update'
update_dir.mkdir(mode=0o755, exist_ok=True)
shutil.chown(update_dir, user='outpost-coord', group='outpost-coord')
```
When an update is pushed to the coordinator (`server/environment/updater.ts:147-191`), `outpost-coord` writes `incoming.tar.gz` and `incoming.json` into `/var/lib/outpost-native/update`, then triggers `/run/outpost-updater/control.sock`. Systemd spawns `/usr/local/bin/outpost-ctl apply --from-incoming` as **`root`**. Inside `deploy/environment/outpost-ctl.mjs:837-885`:
```js
const workDir = join(releasesDir, `.staging-in-${operationId.slice(0, 8)}`);
mkdirSync(workDir, { recursive: true, mode: 0o700 });
privateTar = join(workDir, 'release.tar.gz');
...
const incTar = join(updateDir, 'incoming.tar.gz');
const incJson = join(updateDir, 'incoming.json');
try {
  renameSync(incTar, privateTar);
} catch (err) {
  if (err?.code !== 'EXDEV') throw err;
  copyFileSync(incTar, privateTar);
  rmSync(incTar, { force: true });
}
metadata = JSON.parse(readFileSync(incJson, 'utf8'));
...
const signed = verifySignedRelease(metadata, privateTar, publisherKey);
...
validateTarballEntries(privateTar);
exec('/usr/bin/tar', ['-xzf', privateTar, '--no-same-owner', '--no-same-permissions', '-C', stagingDir], { timeout: 120_000 });
```

**Why this is a critical security risk:**
The comment on line 835 claims *"Copy/move inputs into root-owned temp location so unprivileged coordinator cannot race us."* That assumption is **false** on Linux whenever `/var/lib` and `/opt` are on the same filesystem (the standard single-partition Ubuntu layout):
1. **Symlink TOCTOU bypass:** Because `/var/lib/outpost-native/update` is owned by `outpost-coord` (and is NOT sticky world-writable like `/tmp`), Linux `fs.protected_symlinks=1` does **not** prevent `root` from following symlinks owned by `outpost-coord`. An attacker who compromises `outpost-coord` (e.g., via unsandboxed Chrome or a malicious task) creates a symlink `incoming.tar.gz -> /var/lib/outpost-native/update/backing.tar.gz` pointing to a genuinely signed tarball. `renameSync(incTar, privateTar)` moves the **symlink itself** into `workDir/release.tar.gz` without copying bytes. `verifySignedRelease` follows the symlink and validates the genuine Ed25519 signature + SHA-256. During the multi-second window while `tar -tzf` runs, `outpost-coord` atomically renames an unsigned malicious tarball over `backing.tar.gz`. `tar -xzf privateTar` then extracts attacker code as **`root`**, restarts `outpost-native-host.service` as **`root`**, and `selfUpdateCtl` overwrites `/usr/local/bin/outpost-ctl` (root).
2. **Hardlink TOCTOU bypass:** Even if symlinks were rejected, `outpost-coord` can create a hardlink `incoming.tar.gz` ↔ `backing.tar.gz` (both owned by `outpost-coord`, so `fs.protected_hardlinks=1` allows it). `renameSync` moves the directory entry into `workDir`, but the underlying inode remains writable by `outpost-coord` via `backing.tar.gz`. `outpost-coord` overwrites the verified bytes in place between `verifySignedRelease` and `tar -xzf`.
3. **Cross-filesystem (`EXDEV`) DoS:** Even when `/var/lib` and `/opt` are separate mounts, `copyFileSync(incTar, privateTar)` follows symlinks with no size cap before `verifySignedRelease` runs; symlinking `incoming.tar.gz -> /dev/zero` or a FIFO fills `/opt` disk or permanently hangs the root updater.

---

### Issue S-02: `outpost-coord` → `root` Arbitrary File Append (`history.log`) & Root Secret Disclosure (`incoming.json`)

**Current code:**
`deploy/environment/outpost-ctl.mjs:379-386, 855, 987-989`:
```js
function log(message) {
  const line = `[${new Date(now()).toISOString()}] ${message}\n`;
  try {
    mkdirSync(updateDir, { recursive: true, mode: 0o755 });
    appendFileSync(historyPath, line, { mode: 0o644 });
  } catch { /* best-effort log */ }
```
```js
metadata = JSON.parse(readFileSync(incJson, 'utf8'));
...
// On error (lines 987-988):
const message = error instanceof Error ? error.message : String(error);
log(`Update failed: ${message}`);
```
And `deploy/environment/migrate_v2_updater.py:468-484`:
```python
tmp_tar = update_dir / f'.incoming.{os.getpid()}.tar.gz.tmp'
with tmp_tar.open('wb') as out: ...
atomic_write(update_dir / 'incoming.json', ..., 0o644)
```

**Why this is a critical security risk:**
Because `outpost-coord` owns `/var/lib/outpost-native/update`:
1. **Arbitrary root file write/append:** `outpost-coord` replaces `history.log` with a symlink to any file on disk (e.g., `/etc/crontab`, `/etc/profile`, `/root/.ssh/authorized_keys`, or `/etc/outpost-native/publisher.pub`). When `root` calls `appendFileSync(historyPath, line)`, the kernel follows the symlink and appends attacker-influenced lines (including multi-line payloads injected via `incoming.json` parse errors) as **`root`**.
2. **Root-only file exfiltration:** `outpost-coord` replaces `incoming.json` with a symlink to a root-only secret file (e.g., `/etc/shadow`, `/etc/outpost-native/host.env`, or `/root/.ssh/id_ed25519`). Root executes `JSON.parse(readFileSync(incJson, 'utf8'))`, which throws `SyntaxError: Unexpected token '<secret prefix>' is not valid JSON`. `outpost-ctl` writes that error message directly into world-readable `status.json` (`0644`), which `outpost-coord` (and remote clients via `update.status`) can read.
3. **Migration script symlink race:** On re-runs of `migrate_v2_updater.py --from-stdin`, `tmp_tar.open('wb')` and `atomic_write` inside `outpost-coord`-owned `update_dir` follow pre-planted symlinks at predictable PID filenames.

---

### Issue S-03: Root Privilege Escalation via Missing Python `-I -B -S` Under `sudo` & Bare `sudo` in `PATH`

**Current code:**
`desktop/src-tauri/src/server_install.rs:106-111, 541-550`:
```rust
pub(super) fn python(source: &str) -> String {
    format!(
        "/usr/bin/python3 -c 'import base64;exec(base64.b64decode(\"{}\"))'",
        STANDARD.encode(source)
    )
}
...
let authorization = if ... uid == 0 {
    ""
} else if password {
    "sudo -k -S -p '' -- "
} else {
    "sudo -n -- "
};
args.extend([
    "--".into(),
    entry.target.host.clone(),
    format!("{authorization}{} --bootstrap", python(source)),
]);
```
And `desktop/src-tauri/src/server_setup.rs:584`:
```rust
args.extend(["--".into(), entry.target.host.clone(), "python3 -".into()]);
```
Bare `sudo` (without `/usr/bin/sudo`) is also used in `server_diagnostics.rs:531,533`, `server_restart.rs:26,694`, and `server_diagnostic_guide.rs:69`.

**Why this is a critical security risk:**
1. **`sys.path[0]` root code execution:** Without Python's `-I` flag (isolated mode, which omits CWD from `sys.path`, ignores `PYTHON*` env vars, and disables user site-packages), `python3 -c ...` inserts `""` (the current working directory) at `sys.path[0]` **before the standard library**. Over SSH, CWD is the unprivileged SSH user's writable `$HOME`. When `sudo` executes `/usr/bin/python3 -c 'import base64;exec(...)' --bootstrap` as `root`, Python loads `$HOME/base64.py` as **`root`**. Even further, `host_install.py:32` executes `from common import ...`, which is not in stdlib and will import `$HOME/common.py` as **`root`**. Any restricted-sudoers account or compromised process that can write a file in `$HOME` escalates directly to `root`.
2. **Sudo password capture via `PATH` hijacking:** Calling bare `sudo` or bare `python3` lets a malicious `$HOME/bin/sudo` wrapper in `PATH` intercept the piped plaintext sudo password before forwarding it.
3. **Argv length hazard:** `INSTALLER` is 56.8 KiB raw → **75.8 KiB** base64 in a single CLI argument, close to Linux's 128 KiB `MAX_ARG_STRLEN` limit.

---

### Issue S-04: Root Tarball Extraction Without Member-Type, Symlink-Target, or Uncompressed-Size Validation

**Current code:**
`deploy/environment/outpost-ctl.mjs:484-501, 880-885, 920-921`:
```js
function validateTarballEntries(tarballPath) {
  const listed = exec('/usr/bin/tar', ['-tzf', tarballPath], { timeout: 60_000 });
  const lines = listed.stdout.split('\n').filter(Boolean);
  ...
  for (const raw of lines) {
    const entry = raw.replace(/^\.\//, '');
    if (!entry || entry === '.') continue;
    if (entry.startsWith('/') || entry.includes('\\') || /[\x00-\x1f]/.test(entry)) ...
    if (entry.split('/').includes('..')) ...
  }
}
...
exec('/usr/bin/tar', ['-xzf', privateTar, '--no-same-owner', '--no-same-permissions', '-C', stagingDir], { timeout: 120_000 });
...
if (chownRoot) exec('/bin/chown', ['-R', 'root:root', stagingDir], { timeout: 60_000 });
exec('/bin/chmod', ['-R', 'a+rX,go-w', stagingDir], { timeout: 60_000 });
```

**Why this is a critical security risk:**
`tar -tzf` lists only entry **paths**, never entry **types**, **symlink/hardlink targets**, or **uncompressed sizes**:
1. **Tar Slip & symlink escape:** An archive containing `deploy/environment/outpost-ctl.mjs -> /var/lib/outpost-native/update/evil.mjs` or `foo -> /etc/systemd/system` followed by `foo/evil.service` passes `validateTarballEntries` completely. Subsequent `readFileSync` calls (`selfUpdateCtl` line 796, `host-manifest.json` line 889, `package.json` line 909, `runtime-pins.json` line 506) follow extracted symlinks as `root`.
2. **Device-node extraction as root:** Because `tar -xzf` runs as `root`, an archive can contain character/block device nodes (e.g., `/dev/sda` major/minor), which `chmod -R a+rX,go-w` on line 921 then makes **world-readable** (`a+r`)!
3. **Decompression bomb & `maxBuffer` failure:** No uncompressed byte limit exists (and under `--allow-unsigned`, not even `MAX_ARCHIVE_BYTES` is checked). Also `defaultExec`'s 16 MiB `maxBuffer` overflows on archives near `MAX_ARCHIVE_ENTRIES = 100_000`.

---

## 2. What Needs to Be Tightened (Exact Implementation Specification)

### A. Privilege-Separated Directory Layout & Safe Ingestion (`outpost-ctl.mjs`, `host_install.py`, `migrate_v2_updater.py`, `updater.ts`)
1. **Split directory ownership:**
   - `/var/lib/outpost-native/update`: owned by **`root:outpost-coord`**, mode **`0750`** (only `root` can create/rename/unlink `status.json` and `history.log`; `outpost-coord` can read `status.json` and traverse to `incoming/`).
   - `/var/lib/outpost-native/update/incoming`: owned by **`outpost-coord:outpost-coord`**, mode **`0750`** (only staging target writable by `outpost-coord`).
   - Update `outpost-ctl.mjs:251` coordinator unit `ReadWritePaths` to `${updateDir}/incoming` (NOT `${updateDir}`!).
   - Update `server/environment/updater.ts` to read `status.json` from `updateDir` and stage uploads into `join(updateDir, 'incoming')`.
2. **Copy from a single `O_NOFOLLOW` FD (never `renameSync` untrusted paths):**
   - Add a helper `copyUntrustedRegularFile(srcPath, destPath, maxBytes)` in `outpost-ctl.mjs`:
     - Verify every directory component from `/var/lib/outpost-native/update` through `incoming` is not a symlink (`lstatSync`).
     - Open `srcPath` with `openSync(srcPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)`.
     - Call `fstatSync(fd)`: require `stat.isFile()`, `stat.nlink === 1`, and `stat.size > 0 && stat.size <= maxBytes` (`256 MiB` for tarball, `64 KiB` for manifest JSON).
     - Stream from `fd` in 64 KiB chunks into a newly created `destPath` (`openSync(destPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)`), counting exact bytes read (abort if `> maxBytes`) and computing SHA-256 simultaneously.
     - Close both FDs, then unlink `srcPath`.
   - Use this helper for both `incoming/incoming.tar.gz` and `incoming/incoming.json` — and never touch `incTar`/`incJson` again after copying into root-owned `0700` `workDir`.
3. **Harden `history.log` and `status.json`:**
   - Open `history.log` with `O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW` mode `0o640` (group `outpost-coord`), verify `fstatSync().isFile()` and `uid === 0`, and cap/rotate at 1 MiB.
   - Write `status.json` mode `0o640` (`root:outpost-coord`), sanitize parse error messages (never embed raw file bytes from `JSON.parse` `SyntaxError` into `status.json` or `history.log`).
   - In `migrate_v2_updater.py`, stage `--from-stdin` payloads in a root-owned `0700` temp directory (`tempfile.mkdtemp(dir=PREFIX / 'releases')`) instead of `update_dir`.

### B. Strict Tarball Member & Extraction Validation (`outpost-ctl.mjs`)
1. Replace `tar -tzf` + raw `tar -xzf` with strict member inspection and extraction (matching `common.py:206-225` and `sign-releases.mjs:131-156`):
   - Stream/decompress with a hard **uncompressed total byte cap** (e.g., `512 * 1024 * 1024`) and entry count cap (`100_000`), even when `--allow-unsigned` is passed.
   - Reject **every** member that is not a regular file (`0`), directory (`5`), or an explicitly permitted internal `node_modules/` relative symlink (`2`). Explicitly reject hardlinks (`1`), char/block devices (`3`, `4`), FIFOs (`6`), and GNU sparse/volume headers.
   - For any symlink inside `node_modules/`, verify `linkname` is relative, contains no null/control chars, and resolves strictly within `stagingDir/node_modules/`.
   - Reject duplicate normalized paths and parent file/symlink conflicts.
   - After extraction, verify `lstatSync(file).isFile()` (not symlink) before reading `host-manifest.json`, `package.json`, `runtime-pins.json`, and `deploy/environment/outpost-ctl.mjs` (in `selfUpdateCtl`).

### C. Python Isolation & Absolute `/usr/bin/sudo` in Tauri Rust (`server_install.rs`, `server_setup.rs`, `server_diagnostics.rs`, `server_restart.rs`)
1. Change `server_install.rs::python()` to run `/usr/bin/python3 -I -B -S -c ...` (or stream `INSTALLER` over stdin via the same `-I -B -S` SHA-256 bootstrap pattern used by `setup_restart_bootstrap.py`, which also eliminates the 75.8 KiB argv limit hazard).
2. Change `server_setup.rs:584` from `"python3 -"` to `"/usr/bin/python3 -I -B -S -"`.
3. Replace **every** bare `"sudo "` with `"/usr/bin/sudo "` across:
   - `desktop/src-tauri/src/server_install.rs:542, 544`
   - `desktop/src-tauri/src/server_diagnostics.rs:531, 533`
   - `desktop/src-tauri/src/server_restart.rs:26, 694`
   - `desktop/src-tauri/src/server_diagnostic_guide.rs:69`

---

## 3. Verification & Acceptance Criteria

- [ ] Unit test in `deploy/environment/outpost-ctl.test.mjs` proves that symlinking `incoming/incoming.tar.gz`, `incoming/incoming.json`, or `history.log` is rejected (`O_NOFOLLOW`) and never reads/modifies target files or leaks target file bytes into `status.json`.
- [ ] Unit test proves that a hardlinked `incoming/incoming.tar.gz` (`nlink === 2`) is rejected before signature verification.
- [ ] Unit test proves that tarballs containing hardlinks, device nodes, FIFOs, escaping symlinks, symlinks outside `node_modules/`, or uncompressed payloads exceeding the cap are rejected before extraction.
- [ ] Unit tests in `deploy/environment/test_host_install.py` and `test_migrate_v2_updater.py` verify `/var/lib/outpost-native/update` is `0750 root:outpost-coord`, `/var/lib/outpost-native/update/incoming` is `0750 outpost-coord:outpost-coord`, and coordinator unit `ReadWritePaths` grants write access only to `incoming/`.
- [ ] Rust unit tests in `server_install.rs`, `server_setup.rs`, `server_diagnostics.rs`, and `server_restart.rs` assert every remote invocation uses `/usr/bin/sudo` and `/usr/bin/python3 -I -B -S`.
- [ ] `node --test deploy/environment/outpost-ctl.test.mjs`, `python3 -m unittest discover -s deploy/environment -p 'test_*.py'`, and `cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked --no-default-features` all pass.
