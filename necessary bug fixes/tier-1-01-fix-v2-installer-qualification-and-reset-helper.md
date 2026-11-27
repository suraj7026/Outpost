# Tier 1 — Spec 01: Fix v2 Installer, Runtime Qualification, Doctor, and Reset Helper (P-01, P-02, P-03)

- **Tier / Priority:** Tier 1 — P0 (Critical Production-Readiness Blocker)
- **Category:** Production Readiness / Deployment, Packaging & Recovery Reliability
- **Findings Covered:** P-01, P-02, P-03
- **Affected Files:**
  - `server/environment/qualify-runtime.ts` (lines 93–96)
  - `deploy/environment/host_install.py` (lines 607–627, 646–653, 659–661, 706–727, 766–775, 797–830)
  - `deploy/environment/outpost-ctl.mjs` (lines 555–579, 768–783)
  - `deploy/environment/doctor.py` (lines 90–156)
  - `desktop/src-tauri/src/setup_restart_helper.py` (lines 80–82, 330–336, 391, 1072–1100, 1188–1225, 1410–1420, 2110–2120, 2352–2365)

---

## Overview

Three foundational v2 lifecycle scripts are currently broken against the shipped prebuilt v2 release tarball (`host-release.tar.gz`, 31.3 MiB, 20,676 members, compiled `.js` server + bundled `node_modules/`):

1. **P-01 (`qualify-runtime.ts`):** Fails open and exits `0` without running a single qualification check whenever invoked through a symlink (including `/opt/outpost-native/current/...` on every v2 server and `/var` → `/private/var` on macOS).
2. **P-02 (`host_install.py`):** Guaranteed `PermissionError` on every fresh browser-enabled prebuilt v2 install; breaks `node_modules/.bin/*` symlinks during copy; installs `uv` inside versioned Node dirs; and hardcodes `OUTPOST_BROWSER_PYTHON` to the initial release directory which `pruneReleases()` deletes after 3 updates.
3. **P-03 (`setup_restart_helper.py` & `doctor.py`):** Hard-rejects every current v2 release archive and every healthy v2 installation across six separate schema/size/symlink/unit-file mismatches, completely breaking Desktop "Reset Server" and `doctor.py` diagnostics.

---

## 1. P-01: `qualify-runtime.ts` Symlink Entry-Point Bypass (Fail-Open Qualification)

### How the Current Code Works

In `server/environment/qualify-runtime.ts:93-96`:
```ts
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await (process.argv[2] === '--isolated-qualification' && process.argv[3] ? qualifyIsolated(process.argv[3]) : qualifyRuntime())
    .catch(() => { console.error('Managed runtime qualification failed'); process.exitCode = 1; });
}
```
Notice the discrepancy with line 13:
```ts
fileURLToPath(import.meta.url), '--isolated-qualification', directory
```
Node.js resolves symlinks when computing `import.meta.url` (returning the canonical path such as `file:///opt/outpost-native/releases/host-<sha>/server/environment/qualify-runtime.js` or `file:///private/var/...`), whereas `path.resolve(process.argv[1])` is purely lexical and **does not resolve symlinks** (returning `file:///opt/outpost-native/current/server/environment/qualify-runtime.js` or `file:///var/...`).

### Why This Is a Production Blocker

When `qualify-runtime.js` (or `.ts`) is invoked via a symlinked path:
- `import.meta.url === pathToFileURL(resolve(process.argv[1])).href` evaluates to **`false`**.
- The script does not run `qualifyRuntime()` or `qualifyIsolated()`, prints nothing, and exits with status **`0`**.
- **Empirically verified:** `server/environment/qualify-runtime.test.ts:48` already fails in this repository (`0 !== 1`) because macOS `/var/folders/...` symlinks to `/private/var/folders/...` — proving a broken runtime passes qualification with exit code `0` on any symlinked host path (including every v2 server invoking `/opt/outpost-native/current/...`).

### What Needs to Be Tightened

1. **Canonicalize both sides with `realpathSync` (`server/environment/qualify-runtime.ts:1-6, 93-96`):**
   ```ts
   import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

   function isDirectEntry(): boolean {
     if (!process.argv[1]) return false;
     try {
       return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
     } catch {
       return false;
     }
   }

   if (isDirectEntry()) {
     await (process.argv[2] === '--isolated-qualification' && process.argv[3]
       ? qualifyIsolated(process.argv[3])
       : qualifyRuntime())
       .catch((err) => {
         console.error('Managed runtime qualification failed', err instanceof Error ? err.message : '');
         process.exitCode = 1;
       });
   }
   ```
2. **Fail loudly when `--isolated-qualification` runs without reaching the sentinel:**
   - Have `qualifyIsolated()` emit a structured sentinel line on `stdout` (e.g., `OUTPOST_QUALIFICATION_OK\n`) and assert in `qualifyRuntime()` that `stdout` contains that exact sentinel. That way, even if an invocation mismatch occurs in the future, `qualifyRuntime()` can never fail open with a silent exit `0`.

---

## 2. P-02: Fresh v2 Prebuilt Browser Install Fails with `PermissionError` & Breaks After 3 Updates

### How the Current Code Works

Trace a fresh install of a prebuilt v2 release tarball (`host-release.tar.gz`) with `browser: true` through `deploy/environment/host_install.py`:

1. **`accounts()` (`lines 607, 626`):**
   ```python
   self.release.mkdir(mode=0o755)
   ...
   shutil.copytree(self.operation / 'source', self.release, dirs_exist_ok=True)
   ```
   - `self.release` is created owned by **`root:root`** (`0755`).
   - `shutil.copytree(..., dirs_exist_ok=True)` omits **`symlinks=True`**. Python's default (`symlinks=False`) dereferences every symlink in `node_modules/.bin/*` into broken/unlinked copies (or fails with `shutil.Error` on dangling symlinks).
2. **`dependencies()` (`lines 646-652`):**
   ```python
   def dependencies(self) -> None:
       if (self.release / 'node_modules').is_dir() and (self.release / 'server/main.js').is_file():
           return
       self.run(['/bin/chown', '-R', 'outpost-build:outpost-build', str(self.release)], command_id='dependencies.build-ownership')
   ```
   - Because prebuilt v2 tarballs ship `node_modules/` and `server/main.js`, `dependencies()` **returns immediately on line 649**, skipping the `chown -R outpost-build:outpost-build` on line 650!
   - `self.release` remains owned by `root:root` with mode `0755`.
3. **`browsers()` (`lines 659-661, 706-714`):**
   ```python
   env = {**self.environment,
          'UV_PYTHON_INSTALL_DIR': str(self.release / 'python'), 'UV_CACHE_DIR': str(self.operation / 'build-home/cache'),
          'UV_LINK_MODE': 'copy'}
   ...
   uv = self.release / 'node/bin/uv'
   ...
   self.run([str(uv), 'sync', '--frozen', '--no-dev', '--project', str(self.release / 'server/browser-engine'), '--python', pins['pythonVersion']],
            command_id='browser.python-sync', user='outpost-build', env=env, timeout=1200)
   ```
   - Runs `uv sync` as unprivileged **`user='outpost-build'`** attempting to create `self.release/python` and `self.release/server/browser-engine/.venv` inside a **`root:root` `0755`** directory → **guaranteed `PermissionError` on every fresh browser-enabled v2 install**.
   - Additionally, `uv` is written to `self.release/node/bin/uv` (which via symlink lands inside `/opt/outpost-native/runtimes/node-<ver>/bin/uv`). When a future release bumps `nodeVersion`, `ensureSharedNode` in `outpost-ctl.mjs:555` switches `runtimes/node` to the new `node-<newVer>` directory which has **no `uv` binary**, silently skipping browser dependency updates on `outpost-ctl.mjs:572-578` and logging a non-existent CLI command (`sudo outpost-ctl setup-browser`).
4. **`configuration()` (`lines 766-774`):**
   ```python
   if self.request['browser']:
       browser_py = PREFIX / 'runtimes/browser-venv/bin/python'
       if not browser_py.exists():
           browser_py = self.release / 'server/browser-engine/.venv/bin/python'
       coordinator.update(
           OUTPOST_BROWSER_ENABLED='true',
           OUTPOST_BROWSER_PYTHON=str(browser_py),
   ```
   - Because `browsers()` never created `/opt/outpost-native/runtimes/browser-venv`, `configuration()` falls back to `self.release/server/browser-engine/.venv/bin/python` — a **version-pinned path inside the initial release directory**.
   - `outpost-ctl.mjs` retains `RETAIN_RELEASES = 3`. After 3 updates, `pruneReleases()` deletes the initial release directory while `coordinator.env` still points `OUTPOST_BROWSER_PYTHON` at the deleted path (unless `ensureUnitsMatchRelease` happens to find a newly synced `runtimes/browser-venv`, which never gets created when `uv.lock` didn't change or `uv` was lost on a Node upgrade!).

### Why This Is a Production Blocker

- **100% failure rate on fresh browser installs** using any v2 prebuilt tarball.
- **Silent time-bomb on upgrades:** Even if worked around initially, the 4th server update breaks browser automation (`ENOENT` on `OUTPOST_BROWSER_PYTHON`), and any Node version upgrade permanently disables `uv`-based browser venv updates.

### What Needs to Be Tightened

1. **Preserve symlinks when copying the source tree (`deploy/environment/host_install.py:626`):**
   - Pass `symlinks=True` (after verifying no symlink inside `self.operation / 'source'` escapes the source root):
     ```python
     shutil.copytree(self.operation / 'source', self.release, symlinks=True, dirs_exist_ok=True)
     ```
2. **Install `uv`, shared Python, and shared `browser-venv` under `/opt/outpost-native/runtimes/` (`host_install.py:654-727, 766-774`):**
   - Install `uv` at a Node-version-independent path: `/opt/outpost-native/runtimes/bin/uv` (`0755`, `root:root`).
   - Create staging directories owned by `outpost-build:outpost-build` (`0755`) for:
     - `UV_PYTHON_INSTALL_DIR = PREFIX / 'runtimes/python'`
     - `UV_PROJECT_ENVIRONMENT = PREFIX / 'runtimes/browser-venv'`
   - Copy `pyproject.toml` and `uv.lock` into an `outpost-build`-owned temp project dir inside `self.operation` (never writing into `self.release`), run `uv sync --frozen --no-dev --project <temp> --python <ver>` as `outpost-build`.
   - Write `sha256(uv.lock)` to `PREFIX / 'runtimes/browser-venv/.lock-sha256'` (`0644`).
   - Seal `PREFIX / 'runtimes/python'` and `PREFIX / 'runtimes/browser-venv'` as `root:root`, `a+rX,go-w` immediately after validation (matching `outpost-ctl.mjs:604-605`).
   - Always set `OUTPOST_BROWSER_PYTHON=/opt/outpost-native/runtimes/browser-venv/bin/python` in `coordinator.env` — never point `coordinator.env` at a per-release directory.
3. **Update `outpost-ctl.mjs` (`lines 572-578, 768-783`):**
   - Search for `uv` in order: `/opt/outpost-native/runtimes/bin/uv`, `/opt/outpost-native/runtimes/node/bin/uv`, `/usr/local/bin/uv`, and if absent, bootstrap `uv` from `runtime-pins.json` (`uvUrl` + `uvSha256`) into `/opt/outpost-native/runtimes/bin/uv` (so Node bumps never lose `uv`).
   - Remove the bogus `sudo outpost-ctl setup-browser` log message (either implement `setup-browser` or fail the update clearly if `browser-venv` is missing and `uv` cannot be provisioned).
   - Ensure `syncBrowserVenvIfNeeded()` runs even if `uv.lock` hasn't changed when `/opt/outpost-native/runtimes/browser-venv/bin/python` does not yet exist (migrating legacy installs whose `OUTPOST_BROWSER_PYTHON` pointed into a per-release `.venv`).

---

## 3. P-03: `setup_restart_helper.py` and `doctor.py` Reject Every Current v2 Release and Healthy v2 Server

### How the Current Code Works

#### A. `desktop/src-tauri/src/setup_restart_helper.py`
The helper enforces hardcoded v1 limits and exact layout assertions that directly contradict the current v2 `host-release.tar.gz` (**32,852,655 bytes / 31.3 MiB**, **20,676 members**, containing `node_modules/.bin/*` symlinks, compiled `.js` entrypoints, `runtimes/`, `publisher.pub`, `update/`, and `outpost-updater.socket`):

1. **Archive size & member limits (`lines 80-81`):**
   - `MAX_ARCHIVE_BYTES = 16 * 1024 * 1024` (16 MiB) — current tarball is **31.3 MiB**.
   - `MAX_ARCHIVE_MEMBERS = 4096` — current tarball has **20,676 members**.
2. **Symlink rejection (`line 391`):**
   - Rejects every symlink member in the release tarball; prebuilt `node_modules/.bin/*` requires internal relative symlinks.
3. **Exact `request.json` key allowlist (`lines 1413-1416`):**
   - Rejects `publisherPublicKey` (and any new v2 install request fields), which `server_install.rs` now passes in `request.json`.
4. **Hardcoded v1 filesystem & unit-file allowlists (`lines 1072-1098, 1190-1193, 1204-1220`):**
   - `allowed` root directories under `/opt/outpost-native`, `/etc/outpost-native`, `/var/lib/outpost-native` exclude `runtimes/`, `publisher.pub`, `update/`, and `/run/outpost-updater/`.
   - Unit file matcher expects only `--import tsx ... .ts` paths and rejects compiled `node /opt/outpost-native/current/server/main.js` units as well as `outpost-updater.socket`, `outpost-updater@.service`, `outpost-update.service`, and `outpost-rollback.service` (flagging `outpost-updater.socket` as an "unrecognized unit referencing `outpost-coord`").
5. **Additional latent helper bugs (`lines 330-336, 2114-2115, 2356-2361`):**
   - Line 332 rejects stock Ubuntu systemd unit specifiers like `%I`, `%f`, `%%`, `%i` when scanning installed units, causing false rejections on clean hosts.
   - Lines 2114–2115 (`launch_install_detached`) refuse to retry if a previous `systemd-run` transient unit is in `failed` state instead of calling `systemctl reset-failed`.
   - Lines 2356–2361 (`cleanup()`) catch and swallow cleanup failures silently, masking residual root-owned temp artifacts.

#### B. `deploy/environment/doctor.py`
In `deploy/environment/doctor.py:95-101, 129-155`:
```python
check('Python: missing, broken, insecure or non-executable browser venv interpreter',
      lambda: executable(project / '.venv/bin/python', prefix))
check('uv: missing, broken, insecure or non-executable uv binary',
      lambda: any(
          (release / rel).exists() and executable(release / rel, prefix)
          for rel in ('node/bin/uv', 'bin/uv')
      ))
...
for name, user, entry in [('worker', 'outpost-pi', 'server/pi-worker/main.ts'),
                          ('coordinator', 'outpost-coord', 'server/main.ts'), ...]:
    ...
    args = '' if name == 'host' else ' --import tsx'
    installed = Path('/') / release.relative_to(root)
    required = {'User': [user], 'EnvironmentFile': [f'{CONFIG}/{name}.env'],
                'ExecStart': [f'{installed}/node/bin/node{args} {installed}/{entry}']}
```
Every healthy v2 server uses:
- Shared `/opt/outpost-native/runtimes/node/bin/node` and `/opt/outpost-native/current/server/main.js` (NOT `<release>/node/bin/node --import tsx <release>/server/main.ts`).
- Shared `/opt/outpost-native/runtimes/browser-venv/bin/python` and `/opt/outpost-native/runtimes/bin/uv`.
Therefore `doctor.py` reports **3 to 5 false-positive critical failures on every single healthy v2 server**.

### Why This Is a Production Blocker

- **Desktop "Reset / Reinstall Server" (`setup_restart_helper.py`) fails 100% of the time** against every v2 server and every current release tarball.
- **Health diagnostics (`doctor.py`) fail 100% of the time** on healthy v2 servers, making operational verification unusable.

### What Needs to Be Tightened

1. **Update `desktop/src-tauri/src/setup_restart_helper.py`:**
   - Raise `MAX_ARCHIVE_BYTES` to `256 * 1024 * 1024` (matching `outpost-ctl.mjs` and `server/environment/updater.ts`) and `MAX_ARCHIVE_MEMBERS` to `100_000` (with total extracted bytes capped at `1024 * 1024 * 1024`).
   - Permit **safe relative symlinks** inside the archive whose resolved target remains strictly inside the extraction root (no `..` escape, no absolute symlink target, no hardlinks/FIFOs/devices), matching `tier-0-01`'s hardened extractor.
   - Allow `publisherPublicKey` (validated as Ed25519 PEM/raw key format) in `request.json` schema validation.
   - Expand the managed-state allowlists to include:
     - `/opt/outpost-native/runtimes/` and `/opt/outpost-native/previous`
     - `/etc/outpost-native/publisher.pub`
     - `/var/lib/outpost-native/update/`
     - `/run/outpost-updater/`
     - Systemd units: `outpost-updater.socket`, `outpost-updater@.service`, `outpost-update.service`, `outpost-rollback.service` (and stop/disable/remove them cleanly during reset).
   - Accept both v1 (`--import tsx ... .ts`) and v2 (`runtimes/node/bin/node /opt/outpost-native/current/...js`) `ExecStart` patterns in managed unit validation.
   - Fix specifier validation (`line 332`) to allow valid systemd specifiers (`%i`, `%I`, `%f`, `%n`, `%%`, etc.) in template/system units.
   - In `launch_install_detached` (`lines 2114-2115`), detect `failed` transient units and run `systemctl reset-failed <unit>` before launching.
   - In `cleanup()` (`lines 2356-2361`), log and surface cleanup errors in the structured result payload instead of silently swallowing them.
2. **Update `deploy/environment/doctor.py`:**
   - Check Node at `/opt/outpost-native/runtimes/node/bin/node` (falling back to `release / 'node/bin/node'` only for v1).
   - Check Python browser venv at `/opt/outpost-native/runtimes/browser-venv/bin/python` (falling back to `project / '.venv/bin/python'` only if `OUTPOST_BROWSER_PYTHON` explicitly references it).
   - Check `uv` at `/opt/outpost-native/runtimes/bin/uv` (with fallback to `runtimes/node/bin/uv` or `release/node/bin/uv`).
   - Validate `ExecStart` against **either** v2 static symlink compiled form (`/opt/outpost-native/runtimes/node/bin/node /opt/outpost-native/current/<entry>.js`) **or** legacy v1 form, matching the actual `server/main.js` presence.
   - Add explicit checks for v2 updater health: `/etc/outpost-native/publisher.pub` (mode `0644`, `root:root`), `/usr/local/sbin/outpost-ctl` (mode `0755`, `root:root`), and `outpost-updater.socket` unit permissions (`0644`, `root:root`).

---

## 4. Verification & Acceptance Criteria

- [ ] **P-01:** `tsx --test server/environment/qualify-runtime.test.ts` passes on macOS (`/var` → `/private/var`) and Linux; additionally add a test invoking `qualify-runtime.ts` through an explicit symlink with a broken fixture and assert exit code `1` (never `0`).
- [ ] **P-02:** End-to-end test in `deploy/environment/test_host_install.py` using a prebuilt fixture tarball (`node_modules/` containing a relative `.bin` symlink + `server/main.js`) with `browser: true`:
  - Succeeds without `PermissionError`.
  - Preserves `node_modules/.bin/*` symlinks.
  - Installs `uv` under `runtimes/bin/uv`, Python under `runtimes/python`, and venv under `runtimes/browser-venv` with `.lock-sha256`.
  - Sets `OUTPOST_BROWSER_PYTHON=/opt/outpost-native/runtimes/browser-venv/bin/python` in `coordinator.env`.
  - Survives 4 sequential updates (`pruneReleases` deleting initial release) and a simulated Node version bump without breaking browser launch or `uv` sync.
- [ ] **P-03:**
  - `python3 -m unittest discover -s deploy/environment -p 'test_*.py'` includes v2 `doctor.py` fixture tests asserting `0` findings on a healthy v2 layout.
  - `setup_restart_helper.py` unit tests accept a real packaged v2 `host-release.tar.gz` (>16 MiB, >4096 members, internal relative symlinks, `publisherPublicKey`), accept an existing v2 installation with `outpost-updater.socket` and `runtimes/`, and reject path-escaping symlinks.
