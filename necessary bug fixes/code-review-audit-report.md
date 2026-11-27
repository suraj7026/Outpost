# Outpost — Comprehensive Security, Performance & Production-Readiness Code Review

> **Scope & Verification Method:** Every non-test production file on disk (**289 files / 58,167 LOC**, including the current uncommitted working-tree refactor of 156 modified + 49 untracked files) was audited line-by-line across 7 subsystems. Every claim below was verified directly against the source code, live builds, full test suites, dependency audits, and targeted reproductions.

---

## 1. Executive Summary & Live Verification Baseline

Outpost already has strong engineering primitives in several areas (canonical Ed25519 device auth, pinned `ssh-ed25519` host keys, `-F /dev/null` / `-oProxyCommand=none` SSH isolation, `O_NOFOLLOW` traversal in `WorkspaceReview` and `setup_diagnostic_collector.py`, zero `dangerouslySetInnerHTML`/`eval` in React, and zero credentials in `localStorage`).

However, the current codebase — especially the newly introduced **v2 atomic updater (`outpost-ctl.mjs` / `updater.ts` / `migrate_v2_updater.py`)**, **Chrome-X11 + noVNC browser engine**, **Tauri IPC / trust boundaries**, and **server control-mode & queue changes** — has **16 Critical** and **38+ High** verified issues that must be tightened before production use.

### Live Build, Test, Audit & Reproduction Matrix

| Check | Result | Verified Details |
|---|---|---|
| Server TypeScript (`npm run build`) | **PASS** | `tsc --noEmit` exits 0 |
| Desktop Build (`npm --prefix desktop run build`) | **PASS (Warnings)** | `index-*.js` is **1.34 MB** (376 KB gzip); `preview-*.js` (**542 KB**) ships `#a2ui` in prod; `GoogleSans*.woff2` adds **4.77 MB** |
| Rust Check & Clippy (`cargo check` / `clippy`) | **PASS (12 warnings)** | Includes `clippy::large_enum_variant` (2,880 B) in `desktop/src-tauri/src/server_restart.rs:281-284` |
| Rust Unit Tests (`cargo test --locked`) | **PASS (287/287)** | 287 passed, 0 failed, 5 ignored |
| Python Unit & Engine Tests | **PASS (60/60)** | 49/49 `deploy/environment`, 11/11 `server/browser-engine`, `py_compile` clean |
| Updater / Host-Exec / Signing Tests | **PASS (20/20)** | 6/6 `outpost-ctl`, 2/2 `host-executor`, 12/12 `sign-releases` |
| **Server Test Suite (`tsx --test server/**/*.test.ts`)** | **FAIL (13 failed + hang)** | 1 fail-open symlink bug (`qualify-runtime.test.ts:48`), 11 failures from `defaultTaskMode` flip to `'auto'` (`auto-runtime.test.ts` x4 + **300s exit hang**, `migration.test.ts` x5, `tasks.test.ts`, `scheduler.test.ts`), 1 macOS `/private/var` mismatch (`child-provider-bootstrap.test.ts:34`) |
| **Desktop Test Suite (`npm --prefix desktop test`)** | **FAIL (24/57 failed)** | Only 33/57 passed. Top-level `await` in `@novnc/novnc` breaks esbuild IIFE tests (`test-action-status.ts`, `test-full-control.ts`); unexpected `server_update_status` IPC, layout/palette assertions, and control-mode changes break 22 Playwright suites |
| `npm audit` (root / `desktop`) | **0 root / 6 desktop** | **5 High** (`zod <4.6.6` GHSA-mrhx-c7xc-m3w5 in `@a2ui/react` & `@a2ui/web_core`), **1 Moderate** (`dompurify <=3.4.16`, 6 XSS/bypass GHSAs in `@a2ui/markdown-it`) |
| Live PoC — `SubagentPrivacy` ReDoS | **CONFIRMED** | `new SubagentPrivacy().text('a'.repeat(30000))` blocked Node.js for **2,271.4 ms** (~10.3 s at 65k chars) |
| Live PoC — IPv4-Mapped IMDS SSRF Bypass | **CONFIRMED** | `CompatibleProvider.safeParse({ baseUrl: 'http://[::ffff:169.254.169.254]', ... })` returned **`success: true`** (`[::ffff:a9fe:a9fe]`) |

---

## 2. Tier 0 — Critical Security & Privilege-Escalation Findings

> Every finding in this tier represents a directly exploitable root privilege escalation, cryptographic/trust-boundary break, or full credential theft chain verified in the live source code. Detailed remediation specs live in `tier-0-01` through `tier-0-05`.

### S-01. Local Privilege Escalation (`outpost-coord` → `root`) via Symlink/Hardlink TOCTOU Signature Bypass in `outpost-ctl`
- **Locations:** `deploy/environment/outpost-ctl.mjs:835-885`, `deploy/environment/host_install.py:735-737`, `deploy/environment/migrate_v2_updater.py:370-376`
- **Detailed Spec:** [tier-0-01-root-updater-and-ssh-privilege-escalation.md](./tier-0-01-root-updater-and-ssh-privilege-escalation.md)

### S-02. Local Privilege Escalation (`outpost-coord` → `root`) & Root File Disclosure via `history.log` / `incoming.json` Symlinks
- **Locations:** `deploy/environment/outpost-ctl.mjs:379-386, 855, 987-988`, `deploy/environment/migrate_v2_updater.py:465-488`
- **Detailed Spec:** [tier-0-01-root-updater-and-ssh-privilege-escalation.md](./tier-0-01-root-updater-and-ssh-privilege-escalation.md)

### S-03. Root Privilege Escalation via Missing Python `-I -B -S` & Bare `sudo` in `server_install.rs`
- **Locations:** `desktop/src-tauri/src/server_install.rs:106-111, 541-550`, `desktop/src-tauri/src/server_setup.rs:584`, `desktop/src-tauri/src/server_diagnostics.rs:531-533`, `desktop/src-tauri/src/server_restart.rs:26, 694`
- **Detailed Spec:** [tier-0-01-root-updater-and-ssh-privilege-escalation.md](./tier-0-01-root-updater-and-ssh-privilege-escalation.md)

### S-04. Root Tarball Extraction Lacks Symlink, Hardlink, Device-Node & Uncompressed-Size Validation
- **Locations:** `deploy/environment/outpost-ctl.mjs:484-501, 880-885, 920-921`
- **Detailed Spec:** [tier-0-01-root-updater-and-ssh-privilege-escalation.md](./tier-0-01-root-updater-and-ssh-privilege-escalation.md)

### S-05. Cross-Route Ed25519 Signature Confusion (Method & Path Omitted From Signed Payload on Client & Server)
- **Locations:** `desktop/src-tauri/src/transport.rs:414-447, 858-877`, `server/gateway/http.ts:125-157`, `server/environment/contracts.ts:41-46`
- **Detailed Spec:** [tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md](./tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md)

### S-06. Unauthenticated `environment_register` Enables SSH Route Hijacking & Silent Provider Credential Exfiltration
- **Locations:** `desktop/src-tauri/src/environments.rs:352-442`, `desktop/src-tauri/src/provider_transfer.rs:117-160`
- **Detailed Spec:** [tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md](./tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md)

### S-07. Unverified `host-release.json` `publisherPublicKey` Installed as Remote Root Update Authority
- **Locations:** `desktop/src-tauri/src/server_update.rs:24-42, 320-382`, `desktop/src-tauri/src/server_install.rs:425-435`
- **Detailed Spec:** [tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md](./tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md)

### S-08. RFB Handshake Framing Desynchronization Bypasses View-Only `RfbInputFilter`
- **Locations:** `server/browser/vnc-proxy.ts:96-114, 164-175`
- **Detailed Spec:** [tier-0-03-browser-isolation-vnc-filter-and-ssrf.md](./tier-0-03-browser-isolation-vnc-filter-and-ssrf.md)

### S-09. Plaintext Owner Chrome Profile (`--password-store=basic`) Cloned Into Agent Workspace & Never Deleted; Unauthenticated Local VNC/CDP + Chrome `--no-sandbox`
- **Locations:** `server/browser/sessions.ts:256-272, 743-757`, `server/browser-engine/display.py:193-233, 332-420`
- **Detailed Spec:** [tier-0-03-browser-isolation-vnc-filter-and-ssrf.md](./tier-0-03-browser-isolation-vnc-filter-and-ssrf.md)

### S-10. Full Browser SSRF (Metadata/Loopback/LAN) & Omnibar `file://` / `chrome://` Bypass
- **Locations:** `server/browser/sessions.ts:52, 385-387`, `server/browser-engine/human_input.py:44`, `server/browser-engine/daemon.py:293-296`
- **Detailed Spec:** [tier-0-03-browser-isolation-vnc-filter-and-ssrf.md](./tier-0-03-browser-isolation-vnc-filter-and-ssrf.md)

### S-11. Fail-Open Desktop Control-Mode Gate When `policy` / `action` / `queue_item` Record Is Absent
- **Locations:** `desktop/src/control-mode.ts:27-30, 45-68`
- **Detailed Spec:** [tier-0-05-desktop-fail-closed-control-mode-gate.md](./tier-0-05-desktop-fail-closed-control-mode-gate.md)

### S-12. Standalone Browser Container: `root` UID, Unauthenticated `websockify` CSWSH, Unverified Floating Chrome `.deb`, & `tail -f /dev/null` PID 1
- **Locations:** `deploy/browser-container/Dockerfile:1-26`, `deploy/browser-container/docker-compose.yml:1-16`, `deploy/browser-container/entrypoint.sh:9-33`
- **Detailed Spec:** [tier-0-04-browser-container-hardening.md](./tier-0-04-browser-container-hardening.md)

---

## 3. Tier 1 — Critical & High Production-Readiness Blockers

- **P-01 [CRITICAL]:** Fail-open symlink guard in `server/environment/qualify-runtime.ts:93-96` exits `0` without running qualification. → [tier-1-01](./tier-1-01-fix-v2-installer-qualification-and-reset-helper.md)
- **P-02 [CRITICAL]:** Fresh prebuilt v2 server install with `browser: true` always fails with `PermissionError` in `deploy/environment/host_install.py:607, 646-652, 714` and hardcodes a release-bound `OUTPOST_BROWSER_PYTHON` deleted after 3 updates. → [tier-1-01](./tier-1-01-fix-v2-installer-qualification-and-reset-helper.md)
- **P-03 [CRITICAL]:** `desktop/src-tauri/src/setup_restart_helper.py` and `deploy/environment/doctor.py` are completely incompatible with the current 32.8 MiB prebuilt v2 release bundle and systemd unit layout. → [tier-1-01](./tier-1-01-fix-v2-installer-qualification-and-reset-helper.md)
- **P-04 [CRITICAL]:** Infinite shutdown/cleanup deadlock in `SessionBackground.drain()` via `sessionExtensions.dispose()` (`server/pi-management/session-extensions.ts:103-109`, `session-background.ts:114-160`). → [tier-1-03](./tier-1-03-fix-server-runtime-deadlocks-and-crash-loops.md)
- **P-05 [CRITICAL]:** Zero React Error Boundaries + unvalidated IPC record ingestion (`desktop/src/main.tsx`, `useConnection.ts`) cause permanent crash-on-launch loops with `startupPage: 'last'`. → [tier-1-05](./tier-1-05-fix-desktop-crash-resilience-lockouts-and-failing-tests.md)
- **P-06 [HIGH]:** Broken updater guarantees (`outpost-ctl.mjs` `Type=oneshot` `is-active` bug, PID-file lock race, 300s kill window, partial-upgrade/rollback bricking, infinite systemd restart loop; `Maintenance.startSoftDrain()` 500ms `ZodError` loop & premature `idle: true`; `ServerUpdater.stageAndApply()` upload races; `migrate_v2_updater.py` live SQLite root access). → [tier-1-02](./tier-1-02-fix-v2-updater-soft-drain-and-migration-reliability.md)
- **P-07 [HIGH]:** Server operational deadlocks, crash loops, storage/backup/import/Postgres data integrity bugs, `host-executor`/`runner` FD hangs, APNs JWT churn, and browser/VNC socket crashes & orphan process trees. → [tier-1-03](./tier-1-03-fix-server-runtime-deadlocks-and-crash-loops.md), [tier-1-04](./tier-1-04-fix-storage-backup-import-and-browser-lifecycle.md)
- **P-08 [HIGH]:** Desktop Rust first-launch bricking, permanent `HOST_BUSY` reboot lockout, `Setup::tunnel` async drop leak, `Setup::close()` orphan processes, >8 MiB restart journal bricking, and 13 failing server tests + 24 failing desktop tests. → [tier-1-05](./tier-1-05-fix-desktop-crash-resilience-lockouts-and-failing-tests.md)

---

## 4. Tier 2 — High Security Hardening Summary

- **S-13 – S-19:** `credential_leases` self-revocation DoS, volatile `ReplayCache` + FIFO eviction, `task.pause` replay side effects, `/internal/drain` token separation, `outpost-ctl` anti-downgrade & socket DoS caps, `.env` `0644` window, unverified Chrome `.deb`, predictable `/tmp` deploy scripts, K8s plaintext root HTTP & volume bypass. → [tier-2-01](./tier-2-01-server-auth-replay-and-privilege-separation.md)
- **S-20 – S-21:** `Workspace` TOCTOU/hardlink/FIFO, `Capabilities.probe()` unapproved binary execution, `MediaTools` FFmpeg LFI, IPv4-mapped IMDS & catalogue SSRF bypasses, `WorkerRuns` missing `SubagentRuns` `secrets` list. → [tier-2-02](./tier-2-02-server-tools-ssrf-and-secret-redaction.md)
- **S-22:** Revoked VNC stream persistence, ungated `canResizeVnc`, missing WebSocket `Origin` + URL query tickets, `xdotool` `/proc/<pid>/cmdline` secret exposure, clipboard persistence, full-profile cookie dump, drive-by downloads. → [tier-2-03](./tier-2-03-browser-vnc-auth-input-and-cookie-hardening.md)
- **S-23 – S-25:** IPv6 `localhost` OAuth hijack, missing `.no_proxy()`, `push_update`/`pair` fence bypass, download symlink traversal, `terminal_read` revalidation, missing secret zeroization, host-key canonicalization bypass, remote cancel symlink, binary `/proc` parsing, VNC auto-clipboard hijack, Markdown auto-update link & GFM DoS, BiDi/layman root command disguise, and CSP tightening. → [tier-2-04](./tier-2-04-tauri-rust-and-desktop-ui-security-hardening.md)

---

## 5. Tier 3 — High Performance & Scalability Summary

- **F-01, F-02, F-04, F-07 (Server/Deploy/Scheduler):** `SubagentPrivacy` quadratic ReDoS (2.27s on 30k chars), 500ms SQLite full-table scans & missing indexes, 50ms per-client SSE polling, idle `gates`/`runtimes` memory leak, 50ms/1s sync disk scans, 256 MiB whole-archive RAM reads, `BoundedLog` O(N²) disk writes, uncached `/proc/self/mountinfo`, and `previewCalendar` ±24h blowup. → [tier-3-01](./tier-3-01-server-redos-sqlite-sse-and-worker-performance.md)
- **F-03 (Browser/VNC):** Zero VNC WebSocket backpressure & unbounded fragments/buffers, 3x redundant `DOMSnapshot`+`AXTree` settle polling, infinite CDP `recv()` timeout reset, O(N²) box dedup, full-canvas screenshot + `optimize=True`, sync `cpSync` profile cloning. → [tier-3-02](./tier-3-02-browser-vnc-and-cdp-performance.md)
- **F-05, F-06, F-07 (Desktop):** `NSWindowDidUpdateNotification` CPU storm, main-thread sync Tauri commands & `Terminals::open` lock hold, per-request `reqwest::Client`, 4x 32.8 MiB install archive copies, O(N²) `sse.rs`, `<App>` full remount per chat click, `lastSync` render storm, `useConversationScroll` layout thrash, `BrowserViewer` resize/retry loops, uncapped update polling, and 1.55 MiB eager JS + 4.77 MB font bloat. → [tier-3-03](./tier-3-03-desktop-rust-objc-and-react-performance.md)

---

## 6. Tier 4 — Medium Tightening, Dependencies & Repo Hygiene

- **Server & Runtime Medium Tightening:** [tier-4-01-server-and-runtime-medium-tightening.md](./tier-4-01-server-and-runtime-medium-tightening.md)
- **Desktop Rust & Frontend Medium/Low Tightening:** [tier-4-02-desktop-rust-and-ui-medium-tightening.md](./tier-4-02-desktop-rust-and-ui-medium-tightening.md)
- **Dependencies (`npm audit`), Scrubbing Personal PII & Docs Sync:** [tier-4-03-dependencies-hygiene-and-documentation-sync.md](./tier-4-03-dependencies-hygiene-and-documentation-sync.md)

---

## 7. Audited File Coverage (289 / 289 Production Files)

| Partition | Scope | Files Audited |
|---|---|---|
| 1. Server Core & Gateway | `server/main.ts`, `core/`, `gateway/`, `policy/`, `tasks/`, `scheduler/`, `storage/`, `diagnostics/`, `reliability/`, `environment/` | 36 / 36 |
| 2. Pi Runtime & Capabilities | `server/pi-adapter/`, `pi-management/`, `pi-worker/`, `models/`, `artifacts/`, `brokers/`, `capabilities/`, `research/`, `operations/`, `processes/`, `notifier/`, `media/`, etc. | 69 / 69 |
| 3. Browser & VNC Stack | `server/browser/`, `server/browser-engine/`, `deploy/browser-container/` | 15 / 15 |
| 4. Deploy, Updater & Scripts | `deploy/agent/`, `deploy/environment/`, `scripts/`, root/desktop build configs | 28 / 28 |
| 5. Tauri Rust Core & Native | `desktop/src-tauri/` core Rust modules, `native/*.m`, `Cargo.toml`, `tauri.conf.json`, `capabilities/` | 21 / 21 |
| 6. Tauri Setup, Ops & Helpers | `server_setup*`, `server_install*`, `server_restart*`, `server_reboot*`, `server_diagnostic*`, embedded `setup_*.py` | 18 / 18 |
| 7. Desktop Frontend UI | All non-test files under `desktop/src/**/*` | 92 / 92 |
| *Config/Schema/Misc* | `package.json`, `tsconfig.json`, `desktop/*.mjs`, `desktop/src-tauri/gen/schemas/*` | 10 / 10 |
| **Total** | **100% of production codebase** | **289 / 289** |
