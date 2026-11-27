# Tier 0 — Spec 03: Fix VNC RFB Input Filter Bypass, Plaintext Workspace Chrome Profiles, Local Control Planes & Browser SSRF (S-08, S-09, S-10)

- **Tier / Priority:** Tier 0 — P0 (Stop-Ship Security)
- **Category:** Security (Protocol Framing Desync Bypass, Credential Theft, Local Privilege/Sandbox Bypass, SSRF & Local File Read)
- **Findings Covered:** S-08, S-09, S-10
- **Affected Files:**
  - `server/browser/vnc-proxy.ts` (lines 86–187)
  - `server/browser/sessions.ts` (lines 52, 69–70, 256–272, 385–387, 743–757)
  - `server/browser/direct.ts` (line 9)
  - `server/browser/control-contracts.ts` (lines 8, 17)
  - `server/browser-engine/display.py` (lines 193–234, 317–427)
  - `server/browser-engine/daemon.py` (lines 268–304)
  - `server/browser-engine/human_input.py` (lines 19–45, 72–93, 261–262)

---

## 1. How the Current Code Works & Why It Is a Critical Security Risk

### Issue S-08: RFB Protocol Framing Desynchronization Bypasses View-Only `RfbInputFilter`

**Current code:**
In `server/browser/vnc-proxy.ts:96-114, 164-175`:
```ts
if (this.handshakeRemaining === null) {
  if (this.buffer.length < 12) return Buffer.alloc(0);
  const version = this.buffer.subarray(0, 12).toString('ascii');
  // RFB 3.3 skips client SecurityType byte (12 version + 1 ClientInit); RFB 3.7/3.8 sends 12 + 1 + 1.
  const extra = version === 'RFB 003.003\n' ? 1 : 2;
  out.push(this.buffer.subarray(0, 12));
  this.buffer = this.buffer.subarray(12);
  this.handshakeRemaining = extra;
}
...
} else {
  // Unknown extension message: pass only when interactive, otherwise drop safely
  if (this.canInput()) out.push(this.buffer);
  this.buffer = Buffer.alloc(0);
  break;
}
```

**Why this is a critical security risk:**
1. **View-only input smuggling:** Under RFC 6143 §7.1.1, VNC servers (`Xvnc` / `x11vnc`) treat **any** minor version `< 7` (e.g., `RFB 003.005\n` or `RFB 003.006\n`) as RFB 3.3, where the client sends only **1 byte** (`ClientInit`) after the 12-byte version string. Because `RfbInputFilter` checks strict equality against `'RFB 003.003\n'`, it sets `extra = 2` for `RFB 003.005\n`. The 2nd forwarded byte is therefore consumed by `Xvnc`/`x11vnc` as the **first client-to-server message type** (e.g., `0x04` `KeyEvent` or `0x05` `PointerEvent`)! Proxy and server framing are now permanently out of sync: a view-only client without a human takeover lease can smuggle arbitrary keystrokes, clicks, and clipboard payloads inside proxy-permitted `SetPixelFormat` (`0`) / `FramebufferUpdateRequest` (`3`) frames.
2. **Post-takeover desync on unknown opcodes:** When `canInput()` is `true` and an unknown opcode arrives, lines 166/172 forward raw `this.buffer` without knowing the message's real byte length; if the message continues in the next chunk, `RfbInputFilter` misparses subsequent bytes once control returns to view-only. When `canInput()` is `false`, wiping `this.buffer = Buffer.alloc(0)` discards valid concatenated frames or partial message tails, also breaking alignment.

---

### Issue S-09: Plaintext Owner Chrome Profile Cloned Inside Agent Workspace & Unauthenticated Local VNC/CDP + `--no-sandbox`

**Current code:**
In `server/browser/sessions.ts:266-269, 743-757`:
```ts
} else {
  profileOwner = 'cloned';
  profileDir = join(this.root, 'workspaces', taskId, 'chrome-profile');
  cloneChromeProfile(primaryDir, profileDir);
}
```
In `server/browser-engine/display.py:201-233, 332-341, 366, 414`:
```python
# Under systemd NoNewPrivileges=yes, Chrome's setuid/userns sandbox helper cannot escalate.
for line in Path("/proc/self/status").read_text("utf-8").splitlines():
    if line.startswith("NoNewPrivs:") and line.split(":", 1)[1].strip() == "1":
        return True
...
"--password-store=basic",
"--remote-debugging-address=127.0.0.1",
"--remote-debugging-port=0",
...
if _needs_no_sandbox():
    argv.append("--no-sandbox")
...
# Xvnc:
"-SecurityTypes", "None", "-AlwaysShared", "-AcceptSetDesktopSize=1",
# Xvfb:
"-ac", "-nolisten", "tcp",
# x11vnc:
"-nopw",
```

**Why this is a critical security risk:**
1. **Plaintext owner credentials placed directly inside the agent workspace:** On Linux, `--password-store=basic` disables keyring encryption and encrypts Chrome's `Login Data` and `Cookies` SQLite DBs using the hardcoded static key `"peanuts"` (trivially decrypted in 5 lines of Python). For concurrent tasks, `sessions.ts:267` clones the entire primary Chrome profile directly into `workspaces/<taskId>/chrome-profile`, where workspace `file.read` / `command.run` tools operate — and `stop()` never deletes it! Any prompt-injected task or workspace script can read all owner cookies and saved website passwords off disk.
2. **Chrome ALWAYS runs `--no-sandbox` in native production:** `outpost-ctl.mjs:247` sets `NoNewPrivileges=yes` on `outpost-native-coordinator.service`. `_needs_no_sandbox()` detects `NoNewPrivs: 1` and automatically passes `--no-sandbox` on **every native production server**. A single Chrome renderer bug on any untrusted website yields instant OS RCE as `outpost-coord` (access to `ledger.sqlite`, paired device keys, worker token, and the root `outpost-updater` socket).
3. **Unauthenticated local X11 / VNC / CDP:** `Xvfb -ac` disables all X11 access control on `/tmp/.X11-unix/X<N>`; `Xvnc -SecurityTypes None` and `x11vnc -nopw` open unauthenticated loopback VNC; `--remote-debugging-port=0` opens unauthenticated loopback CDP. Any local process (including `outpost-pi` agent shell commands) can directly attach to X11/VNC/CDP, inject keystrokes, execute `Runtime.evaluate`, and dump all cookies, completely bypassing Outpost's Gate, leases, and `RfbInputFilter`.

---

### Issue S-10: Full Browser SSRF (Cloud Metadata / Loopback / LAN) & Omnibar `file://` / `chrome://` Bypass

**Current code:**
In `server/browser/sessions.ts:52, 385-387`:
```ts
key: z.string().min(1).max(80).optional(),
...
private webUrl(url: string) {
  requireThat(['https:', 'http:'].includes(new URL(url).protocol), 'browser_web_url_required');
}
```
In `server/browser-engine/human_input.py:44` and `daemon.py:293-296`:
```python
"controlormeta+l": "ctrl+l",
...
elif action == "navigate":
    cdp.navigate(str(params["url"]))
elif action == "new_tab":
    cdp.new_tab(str(params["url"]))
```

**Why this is a critical security risk:**
1. **Unrestricted SSRF:** `webUrl()` validates only `http:`/`https:` with no host/IP/private-CIDR/redirect check. Because Chrome shares the host network namespace, a prompt-injected agent (or an external page redirecting via `302`) can navigate Chrome to `http://127.0.0.1:4518/health`, Chrome's own loopback CDP port, `http://169.254.169.254/latest/meta-data/`, `http://127.0.0.1:11434/...`, or internal LAN/Tailscale services and read full responses via `browser.observe()`.
2. **Trivial scheme bypass via X11:** Even though `webUrl()` rejects `file://` and `chrome://`, `human_input.py:44` maps `ControlOrMeta+L` to `ctrl+l` (and the Chrome omnibar sits inside clickable `0..1000` coordinates). A prompt-injected agent can press `ControlOrMeta+L`, type `file:///etc/passwd` or `chrome://password-manager/passwords`, press `Enter`, and read the rendered page via `browser.observe()`. `daemon.py` itself performs zero URL scheme checks, and `direct.ts:9` / `sessions.ts:69-70` omit `.max()` length caps on URLs.

---

## 2. What Needs to Be Tightened (Exact Implementation Specification)

### A. Strict RFB Handshake & Fail-Closed Frame Filter (`server/browser/vnc-proxy.ts`)
1. Replace the version heuristic in `RfbInputFilter` with strict validation:
   - Accept **only** `RFB 003.008\n` (or `/^RFB 003\.00([378])\n$/` with explicit per-version state machine). Throw an error (closing the WebSocket + VNC socket immediately) on any other 12-byte handshake banner.
   - Track exact handshake state: `VERSION` → (`SECURITY_TYPE` for 3.7/3.8, verifying the client selects only allowed SecurityType `1` or proxy-handled auth) → `CLIENT_INIT` → `NORMAL`.
2. In `NORMAL` mode:
   - Replace the fallback `else` branches (`lines 164-175`) with `throw new Error('rfb_unsupported_message')`, immediately tearing down the proxy connection instead of silently clearing `this.buffer` or forwarding unparsed bytes.
   - Reject negative `ClientCutText` extended clipboard lengths outside safe bounds and enforce a hard `MAX_RFB_BUFFER_BYTES = 1024 * 1024`.

### B. Isolate Chrome Profiles, Local Control Planes & Sandbox (`sessions.ts`, `display.py`, `cdp_passive.py`, `outpost-ctl.mjs`)
1. **Move cloned profiles out of workspaces & clean them up:**
   - Change `sessions.ts:267` from `join(this.root, 'workspaces', taskId, 'chrome-profile')` to `join(profileRoot, 'ephemeral', taskId)` with mode `0o700` (completely outside all agent workspaces).
   - Delete `ephemeral/<taskId>` inside `BrowserSessions.stop(taskId)` when `session.profileOwner === 'cloned'`, and sweep any leftover `ephemeral/*` directories on `BrowserSessions` startup.
   - Default non-explicitly-attached tasks to a clean ephemeral profile rather than silently sharing the owner's primary logged-in profile across unrelated tasks (make shared/owner profile opt-in per task or explicit takeover).
2. **Eliminate unauthenticated local X11 / VNC / CDP surfaces:**
   - **X11:** Remove `-ac` from `Xvfb` (`display.py:366`). Generate a random 128-bit MIT-MAGIC-COOKIE via `xauth` into `_runtime_dir/Xauthority` (`0600`), pass `-auth <file>` to both `Xvnc` and `Xvfb`, and export `XAUTHORITY` in `_base_env()`.
   - **VNC:** Bind `Xvnc` to a `0600` Unix domain socket (`-rfbunixpath <runtime_dir>/vnc.sock -rfbunixmode 0600`, disabling TCP with `-rfbport -1`) and connect `vnc-proxy.ts` over that Unix socket; for `x11vnc` fallback, use `-unixpw`/per-session `0600` `-passwdfile` or `-rfbport 0` + Unix socket proxy so no unauthenticated loopback TCP VNC port exists.
   - **CDP:** Switch Chrome from `--remote-debugging-port=0` to `--remote-debugging-pipe` (inherited private pipes FD 3/4 in `daemon.py`) so CDP is never exposed on loopback TCP.
   - **Sandbox:** Run the browser engine in a dedicated isolated browser service/user or container with Chrome's userns/seccomp sandbox **enabled** (do not rely on `--no-sandbox` under `outpost-coord`). Document clearly if `--no-sandbox` is ever explicitly opted in.

### C. Egress SSRF Filtering & Chrome Managed Policy (`sessions.ts`, `daemon.py`, `human_input.py`, `host_install.py`)
1. **Egress SSRF proxy / firewall:**
   - Start a lightweight local validating HTTP/CONNECT proxy (bound to a per-session Unix socket or authenticated loopback port) or configure Chrome via `--proxy-server=...` + `--proxy-bypass-list=<-loopback>` (with DNS resolution inside the proxy checking every resolved IP against private/loopback/link-local/CGNAT/ULA/metadata CIDRs — reusing hardened CIDR validation from `web-url.ts`). This prevents both direct SSRF and external `302` redirects / DNS rebinding to internal hosts.
2. **Chrome Managed Policies:**
   - Have `host_install.py` / `outpost-ctl.mjs` deploy `/etc/opt/chrome/policies/managed/outpost.json` (`0644 root:root`):
     ```json
     {
       "URLBlocklist": ["file://*", "chrome://*", "chrome-extension://*", "devtools://*", "view-source:*", "javascript:*"],
       "DeveloperToolsAvailability": 2,
       "PasswordManagerEnabled": false
     }
     ```
3. **Daemon & key allowlist defense-in-depth:**
   - Validate `http:`/`https:` scheme and length (`<= 4096`) inside `daemon.py` for `start`, `navigate`, and `new_tab` (and add `.max(4096)` to URL schemas in `direct.ts` and `sessions.ts`).
   - Replace free-form `key: z.string().max(80)` in `BrowserAction` and `human_input.py` with a strict allowlist of safe navigation/editing keys (explicitly excluding `ControlOrMeta+L`, `F12`, `Control+Shift+I/J/C`, `Control+O/S/H/J/U`, `Alt+F4`).

---

## 3. Verification & Acceptance Criteria

- [ ] Unit test in `server/browser/vnc-proxy.test.ts` proves `RfbInputFilter` rejects `RFB 003.005\n` and `RFB 003.006\n`, rejects unknown RFB opcodes by throwing (closing the connection), and never leaks key/pointer events during view-only mode.
- [ ] Unit test in `server/browser/sessions.test.ts` confirms cloned Chrome profiles are created under `profileRoot/ephemeral/<taskId>` (never inside `workspaces/<taskId>`), have mode `0700`, and are removed on `stop()`.
- [ ] Python unit tests in `server/browser-engine/test_engine.py` assert `Xvfb` never receives `-ac`, `XAUTHORITY` is generated `0600` and passed via `-auth`, `Xvnc` binds a `0600` Unix socket (no `-SecurityTypes None` TCP port), `daemon.py` rejects `file://`/`chrome://`/`javascript:` URLs, and `press_key` rejects `ControlOrMeta+L` / `F12` / `-flag`.
- [ ] Integration test proves Chrome navigation to `http://127.0.0.1:<port>`, `http://169.254.169.254/`, and `http://[::1]/` (including via `302` redirect) is blocked.
- [ ] `npx tsx --test server/browser/*.test.ts` and `server/browser-engine/.venv/bin/pytest` pass.
