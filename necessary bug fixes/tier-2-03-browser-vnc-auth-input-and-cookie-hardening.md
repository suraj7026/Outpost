# Tier 2 — Spec 03: Harden Browser VNC Auth, Input Secret Handling, Cookies & Downloads (S-22)

- **Tier / Priority:** Tier 2 — P1 (High Security Hardening)
- **Category:** Security (Session Revocation, CSWSH, Secret Exposure, Prompt Injection & Drive-By Downloads)
- **Findings Covered:** S-22
- **Affected Files:**
  - `server/browser/vnc-proxy.ts` (lines 198–267, 315–318)
  - `server/browser/control.ts` (lines 129–153, 253–279, 349–355)
  - `server/browser/sessions.ts` (line 185)
  - `server/browser-engine/daemon.py` (line 50)
  - `server/browser-engine/human_input.py` (lines 72–93, 220–262)
  - `server/browser-engine/cdp_passive.py` (lines 165–190, 464–467, 739–746, 784–790, 865–870)
  - `desktop/src/BrowserViewer.tsx` (VNC ticket transport)

---

## Overview

Even after fixing the Tier 0 `RfbInputFilter` framing bypass and Chrome isolation (`tier-0-03`), the browser/VNC subsystem retains **seven high-severity security weaknesses** spanning WebSocket authorization, live revocation, OS-level password/clipboard leaks, unscoped cookie export, hidden-DOM prompt injection, and silent drive-by downloads.

---

## 1. Live VNC Revocation, `canResizeVnc` Bypass & Silent Eavesdropping

### How the Current Code Works

In `server/browser/vnc-proxy.ts:198-267, 315-318`, `server/browser/control.ts:129-153, 253-279`, and `server/browser-engine/daemon.py:50`:
1. **Revoked devices keep active VNC connections forever:** When `device.revoke` revokes a paired device, `vnc-proxy.ts` has no active-socket registry indexed by `deviceId` and never re-checks device validity on incoming frames. A revoked device keeps watching (and if it held a lease, controlling) the live browser screen indefinitely until the browser session closes.
2. **`canResizeVnc` ignores lease ownership and revocation:** `control.ts` implements `canResizeVnc(taskId)` without passing `deviceId`! Any connected viewer — even a view-only or revoked device — can send `SetDesktopSize` RFB frames to resize the live browser viewport during another device's active takeover. Worse, `daemon.py:50` updates geometry without invalidating `last_elements`, causing stale click coordinates for subsequent actions.
3. **Silent eavesdropping during human takeover:** Any other paired device can request a VNC ticket and silently watch the screen while Device A is actively typing passwords/2FA codes during a takeover lease, with zero indication to Device A or enforcement of exclusive viewing during sensitive takeover.

### What Needs to Be Tightened

- Maintain a registry `activeVncSockets: Map<string, Set<() => void>>` keyed by `deviceId` (and `taskId`) inside `BrowserControl` / `vnc-proxy.ts`. Expose `disconnectDevice(deviceId)` and call it synchronously from `coordinator.ts` whenever `device.revoke` succeeds.
- Update `canResizeVnc(taskId, deviceId)` to require an **active, non-revoked device** that either holds the active human-control lease (or, when no lease is active, is an authorized non-revoked device if resizing is explicitly permitted). Always clear `last_elements` inside `daemon.py` whenever desktop geometry changes.
- While a human takeover lease is held by `lease.deviceId`, either reject VNC ticket issuance for other devices (`409 browser_control_held_by_other_device`) or explicitly surface active viewer count and require lease-holder consent.

---

## 2. WebSocket Handshake Validation (`Origin`, `Upgrade`, `Version`) & Ticket-in-URL Leak

### How the Current Code Works

In `server/browser/vnc-proxy.ts:198-232`:
- Never checks `req.headers.upgrade?.toLowerCase() === 'websocket'`, `req.headers['sec-websocket-version'] === '13'`, or `req.headers.origin`.
- Accepts the single-use VNC ticket in the URL query string (`?ticket=<secret>`), which leaks into HTTP access logs, reverse proxy logs, and browser/WebView navigation traces.

### What Needs to Be Tightened

- Strictly validate:
  - `req.method === 'GET'`
  - `String(req.headers.upgrade ?? '').toLowerCase() === 'websocket'`
  - `req.headers['sec-websocket-version'] === '13'`
  - `Sec-WebSocket-Key` is valid 16-byte base64 (`/^[A-Za-z0-9+/]{22}==$/`)
  - **`Origin` check:** Reject requests bearing a cross-origin web `Origin` header not on an explicit allowlist (`tauri://localhost`, `http://tauri.localhost`, `http://127.0.0.1:1420` in dev, or absent for native non-browser clients) with `403 Forbidden`.
- **Move VNC ticket out of the URL query string:**
  - Transmit the short-lived ticket via the `Sec-WebSocket-Protocol` subprotocol header (e.g., `binary, outpost-ticket.<base64url>` — echoed back as `Sec-WebSocket-Protocol: binary` only, never echoing the ticket!) or a first authenticated WebSocket frame, deprecating `?ticket=` (and rejecting `?ticket=` once the desktop client updates).

---

## 3. `human_input.py`: Password Leakage via `/proc/<pid>/cmdline`, Clipboard Retention & `xdotool` Option Injection

### How the Current Code Works

In `server/browser-engine/human_input.py:72-93, 220-262`:
1. **`xdotool type -- <text>` (`lines 220-235`):** Passes typed text (including passwords, OTPs, API keys) as a command-line argument! On Linux, `/proc/<pid>/cmdline` is world-readable by default (`hidepid=0`), exposing every typed secret to any local user (`outpost-pi`, SSH users, monitoring daemons).
2. **`xclip` permanent clipboard retention (`lines 245-262`):** Pastes long/non-ASCII text by loading it into the X11 clipboard (`xclip -selection clipboard`), sends `Ctrl+V`, and **never clears the clipboard** afterward! Any website opened later in that Chrome session (or any subsequent paste) can read the retained secret.
3. **`press_key` option injection (`lines 72-93`):** Runs `xdotool key <combo>` **without `--`**, allowing a key string starting with `-` (e.g., `--window ...` or `--repeat 999999`) to inject arbitrary `xdotool` flags!

### What Needs to Be Tightened

1. **Eliminate `/proc/<pid>/cmdline` exposure:**
   - Replace `xdotool type -- <text>` with `xdotool -` (reading commands from **`stdin`**, never `argv`!) OR send keystrokes directly via X11 XTEST (`python-xlib` / CDP `Input.insertText` / `Input.dispatchKeyEvent` over the local CDP socket). Reading via `stdin` / CDP ensures secrets never appear in `/proc/<pid>/cmdline`.
2. **Wipe clipboard immediately after paste:**
   - After `Ctrl+V` completes (with a short settle delay, e.g., `150ms`), unconditionally overwrite the X11 `clipboard` and `primary` selections with an empty string (`xclip -selection clipboard < /dev/null`) in a `finally` block. Prefer CDP `Input.insertText` for non-ASCII/long strings so the X11 clipboard doesn't need to be touched at all.
3. **Strict `press_key` allowlist + `--` delimiter:**
   - Validate `key` against an explicit regex/allowlist of valid X11 keysyms and modifiers (`^(?:(?:ctrl|alt|shift|super|meta)\+)*[A-Za-z0-9_]+$`, max length 64) and always pass `--` before the key argument.

---

## 4. Unscoped Cookie Export/Import, Secret Redaction Gaps, Hidden-DOM Prompt Injection & Drive-By Downloads

### How the Current Code Works

1. **`cookies_export` & `cookies_import` (`control.ts:349-355`, `sessions.ts:185`, `cdp_passive.py:165-190`):**
   - `cookies_export` calls CDP `Network.getAllCookies` and dumps **every cookie from every domain** in the Chrome profile (including bank, email, and cloud auth sessions unrelated to the current task).
   - `cookies_import` accepts arbitrary unvalidated cookie arrays without running under the session lock or checking domain/scheme constraints.
2. **Incomplete secret redaction (`cdp_passive.py:739-746, 784-790`):**
   - Only masks `type="password"` fields; misses `autocomplete="one-time-code"` / OTP / CVV / SSN inputs and sensitive query parameters (`?code=`, `?token=`, `?access_token=`, `?api_key=`, `?session=`) in page URLs that get saved verbatim to the SQLite ledger!
3. **Hidden/offscreen DOM prompt injection (`cdp_passive.py:464-467`):**
   - `extract_page_text_from_ax` extracts text nodes from the Accessibility Tree without filtering `aria-hidden`, `display:none`, `visibility:hidden`, `opacity:0`, zero-size (`0x0`), or offscreen (`left: -9999px`) elements — making it trivial for malicious webpages to inject invisible prompt-injection instructions to the agent.
4. **Silent drive-by downloads (`cdp_passive.py:865-870`):**
   - Configures `Page.setDownloadBehavior({ behavior: 'allow', downloadPath })` on the initial target only: any malicious webpage visited by the agent can silently drop executables/archives into the download folder (and newly opened tabs don't inherit the policy, falling back to default Chrome download behavior!).

### What Needs to Be Tightened

- **Scope cookies:** Require an explicit `domains: string[]` filter on `cookies_export` (defaulting to the current page's eTLD+1, never `*` unless explicitly approved by a human), and validate every cookie field (`name`, `value`, `domain`, `path`, `secure`, `httpOnly`, `sameSite`, max count `200`) under the session lock in `cookies_import`.
- **Broaden sensitive input & URL redaction:** Redact inputs matching `autocomplete` in `('one-time-code', 'cc-number', 'cc-csc', 'current-password', 'new-password')` or names/labels matching `otp|2fa|cvv|cvc|pin|secret|token`, and strip/mask sensitive query parameter values (`code`, `token`, `access_token`, `id_token`, `key`, `api_key`, `auth`, `sig`, `signature`, `password`, `session`) before persisting URLs to SQLite or returning observations.
- **Filter hidden text & delimit untrusted web content:** Exclude hidden/zero-area/offscreen nodes from AX/DOM text extraction and clearly tag extracted web text as untrusted data.
- **Deny downloads by default across all targets:** Set `Browser.setDownloadBehavior({ behavior: 'deny' })` (browser-wide, applying to **all** tabs and popups automatically!), and only allow downloads into an isolated per-session staging folder when explicitly requested by an approved action.

---

## 5. Verification & Acceptance Criteria

- [ ] **Revocation & Resize:** Revoking a paired device closes its live VNC WebSocket within `< 100ms`; non-lease/revoked devices receive rejection on `SetDesktopSize`; `daemon.py` clears `last_elements` on resize.
- [ ] **WebSocket Handshake:** Unit tests verify `handleVncUpgrade` rejects `Origin: https://evil.example`, missing `Sec-WebSocket-Version: 13`, and accepts tickets via `Sec-WebSocket-Protocol` without placing secrets in the URL.
- [ ] **Input Safety:** `human_input.py` pytest verifies typed text is never passed in subprocess `argv`, `xclip` is cleared after paste (or bypassed via CDP), and `press_key('--repeat')` is rejected.
- [ ] **Cookies, Redaction & Downloads:** Pytest verifies `cookies_export` filters by domain, sensitive URL query params (`?access_token=...`) are redacted before return, hidden `opacity:0`/`0x0` text is omitted, and `Browser.setDownloadBehavior(behavior='deny')` is applied browser-wide.
