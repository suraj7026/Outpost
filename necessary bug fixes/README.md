# Necessary Bug Fixes — Detailed Engineering Specifications

This folder contains the complete, source-verified audit report and **20 self-contained remediation specifications** covering every security, performance, and production-readiness issue identified across all **289 production files (~58,167 LOC)** of Outpost.

Every specification explains:
1. **How the current code works** (with exact file paths, line numbers, and verbatim code excerpts).
2. **Why it is a security risk, performance bottleneck, or production defect** (concrete exploit chains, failure modes, and live test/PoC proofs).
3. **What needs to be tightened** (exact code-level fixes, invariants, and edge cases).
4. **Verification & acceptance criteria** (tests, commands, and assertions to prove the fix).

- **Full Audit Report:** [code-review-audit-report.md](./code-review-audit-report.md)

---

## Specification Index

### Tier 0 — Critical Security & Privilege Escalation (Stop-Ship)

| Spec | Priority | Findings | Summary |
|---|---|---|---|
| [tier-0-01-root-updater-and-ssh-privilege-escalation.md](./tier-0-01-root-updater-and-ssh-privilege-escalation.md) | P0 | S-01, S-02, S-03, S-04 | Fix `outpost-coord` → `root` LPE via symlink/hardlink TOCTOU and `history.log`/`incoming.json` symlinks in `outpost-ctl.mjs`, missing Python `-I -B -S` / bare `sudo` root LPE in `server_install.rs`, and unsafe root tarball extraction. |
| [tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md](./tier-0-02-ed25519-signature-confusion-and-tauri-trust-boundaries.md) | P0 | S-05, S-06, S-07 | Fix cross-route Ed25519 signature confusion (`transport.rs` / `http.ts`), unauthenticated `environment_register` route hijacking & silent `provider_transfer_start` exfiltration, and unverified `host-release.json` `publisherPublicKey` pinning. |
| [tier-0-03-browser-isolation-vnc-filter-and-ssrf.md](./tier-0-03-browser-isolation-vnc-filter-and-ssrf.md) | P0 | S-08, S-09, S-10 | Fix `RfbInputFilter` RFB handshake framing bypass, plaintext cloned Chrome profiles stored inside agent workspaces, unauthenticated local X11/VNC/CDP + `--no-sandbox`, and browser SSRF / omnibar `file://` bypass. |
| [tier-0-04-browser-container-hardening.md](./tier-0-04-browser-container-hardening.md) | P0 | S-12 | Harden standalone `deploy/browser-container/` against root execution, unauthenticated `websockify` CSWSH, unverified floating Chrome `.deb`, missing limits, and `tail -f /dev/null` PID 1 corruption. |
| [tier-0-05-desktop-fail-closed-control-mode-gate.md](./tier-0-05-desktop-fail-closed-control-mode-gate.md) | P0 | S-11 | Make `taskModeBlocker` and `controlCommandBlocker` in `desktop/src/control-mode.ts` fail closed whenever `policy`, `action`, `queue_item`, or `mode` is missing. |

### Tier 1 — Critical & High Production-Readiness Blockers

| Spec | Priority | Findings | Summary |
|---|---|---|---|
| [tier-1-01-fix-v2-installer-qualification-and-reset-helper.md](./tier-1-01-fix-v2-installer-qualification-and-reset-helper.md) | P0 | P-01, P-02, P-03 | Fix fail-open symlink guard in `qualify-runtime.ts`, guaranteed `PermissionError` & post-3-update breakage in `host_install.py`, and v2 incompatibility in `setup_restart_helper.py` and `doctor.py`. |
| [tier-1-02-fix-v2-updater-soft-drain-and-migration-reliability.md](./tier-1-02-fix-v2-updater-soft-drain-and-migration-reliability.md) | P0 | P-06 | Fix `outpost-ctl` `Type=oneshot` busy check, `flock` locking, 300s kill window, partial-upgrade/rollback bricking, `Maintenance.startSoftDrain()` 500ms error spam & false idle, `ServerUpdater` upload races, and `migrate_v2_updater.py` live SQLite root access. |
| [tier-1-03-fix-server-runtime-deadlocks-and-crash-loops.md](./tier-1-03-fix-server-runtime-deadlocks-and-crash-loops.md) | P1 | P-04, P-07 | Fix infinite `SessionBackground.drain()` deadlock, outbox `LIMIT 20` self-deadlock & serial 5-min tool/APNs stalls, `Scheduler.tick()` poison isolation, `Tasks.recover()` crash loop, `LiveFeed` crashes, `RemotePiRuntime`/`PiProfile`/`AuthFlows`/`within()`/`ollamaCloud` reliability bugs, `host-executor`/`runner` FD hangs, and APNs JWT churn. |
| [tier-1-04-fix-storage-backup-import-and-browser-lifecycle.md](./tier-1-04-fix-storage-backup-import-and-browser-lifecycle.md) | P1 | P-07 | Fix `backup.ts` WAL snapshot corruption, `sqlite-source.ts` schema rejection, `Ledger.compact()` cursor invalidation, Postgres pool poisoning, and browser/VNC socket crashes, orphan Chrome trees, `xclip` pipe deadlock, and lease races. |
| [tier-1-05-fix-desktop-crash-resilience-lockouts-and-failing-tests.md](./tier-1-05-fix-desktop-crash-resilience-lockouts-and-failing-tests.md) | P1 | P-05, P-08 | Add React Error Boundaries + `isServerRecord()` validation, fix Rust first-launch bricking, `HOST_BUSY` reboot lockout, `Setup::tunnel` leak, `Setup::close()` orphan processes, >8 MiB journal bricking, and repair all 13 failing server tests + 24 failing desktop tests. |

### Tier 2 — High Security Hardening

| Spec | Priority | Findings | Summary |
|---|---|---|---|
| [tier-2-01-server-auth-replay-and-privilege-separation.md](./tier-2-01-server-auth-replay-and-privilege-separation.md) | P1 | S-13 – S-19 | Fix `credential_leases` self-revocation DoS, persistent SQLite `ReplayCache`, `task.pause` replay side effects, `/internal/drain` token separation, `outpost-ctl` anti-downgrade & socket caps, `.env` `0600` creation, `/tmp` deploy races, and K8s mTLS/volume isolation. |
| [tier-2-02-server-tools-ssrf-and-secret-redaction.md](./tier-2-02-server-tools-ssrf-and-secret-redaction.md) | P1 | S-20, S-21 | Harden `Workspace` (`O_NOFOLLOW`/`nlink===1`), `Capabilities.probe()`, `MediaTools` FFmpeg LFI, IPv4-mapped IMDS & catalogue SSRF validation, and `WorkerRuns` `SubagentRuns` secret redaction. |
| [tier-2-03-browser-vnc-auth-input-and-cookie-hardening.md](./tier-2-03-browser-vnc-auth-input-and-cookie-hardening.md) | P1 | S-22 | Close live VNC streams on device revocation, gate `canResizeVnc`, validate WebSocket `Origin` & move tickets out of URLs, eliminate `xdotool` argv secret leaks & clipboard retention, scope cookie export, and deny drive-by downloads. |
| [tier-2-04-tauri-rust-and-desktop-ui-security-hardening.md](./tier-2-04-tauri-rust-and-desktop-ui-security-hardening.md) | P1 | S-23, S-24, S-25 | Fix IPv6 `localhost` OAuth hijack, `.no_proxy()` on loopback clients, `push_update`/`pair` fences, download symlink checks, `terminal_read` revalidation, secret zeroization, canonical host-key checks, `native_authorization` migration, binary `/proc` parsing, VNC auto-clipboard disable, hardened Markdown/BiDi/layman copy, and CSP tightening. |

### Tier 3 — High Performance & Scalability

| Spec | Priority | Findings | Summary |
|---|---|---|---|
| [tier-3-01-server-redos-sqlite-sse-and-worker-performance.md](./tier-3-01-server-redos-sqlite-sse-and-worker-performance.md) | P2 | F-01, F-02, F-04, F-07 | Fix `SubagentPrivacy` quadratic ReDoS (2.27s/30k chars), SQLite 500ms full-table scans & missing indexes, 50ms SSE polling, idle `gates`/`runtimes` leaks, 50ms/1s sync disk scans, whole-archive RAM buffering, `BoundedLog` O(N²) I/O, `mountinfo` reparsing, and `previewCalendar` ±24h blowup. |
| [tier-3-02-browser-vnc-and-cdp-performance.md](./tier-3-02-browser-vnc-and-cdp-performance.md) | P2 | F-03 | Add VNC WebSocket backpressure & buffer/fragment caps, lightweight CDP settle (eliminating 3x full `DOMSnapshot`+`AXTree`), monotonic CDP `recv()` deadline, bounded box dedup, persistent `mss` cropped capture, and async profile cloning. |
| [tier-3-03-desktop-rust-objc-and-react-performance.md](./tier-3-03-desktop-rust-objc-and-react-performance.md) | P2 | F-05, F-06, F-07 | Remove `NSWindowDidUpdateNotification` CPU storm, offload sync Tauri commands & `Terminals::open`, pool `reqwest::Client`, stream install uploads, optimize `sse.rs`, eliminate `<App>` remount on chat click, stop React render/layout thrash, fix `ResizeObserver`/update loops, and code-split 1.5 MiB bundle + 4.8 MiB fonts. |

### Tier 4 — Medium Tightening, Dependencies & Repo Hygiene

| Spec | Priority | Findings | Summary |
|---|---|---|---|
| [tier-4-01-server-and-runtime-medium-tightening.md](./tier-4-01-server-and-runtime-medium-tightening.md) | P2 | Tier 4 (Server) | Harden graceful shutdown (`closeAllConnections()`, `PORT`), `Ledger.transaction` listener/rollback isolation, error redaction, pause/steer/queue races, `Maintenance` serialization, `Repository` git flags, `local.ts` IPC token, `child-provider-bootstrap`, `transfers.ts` DH zeroization, `web-url` IPv6 CIDR & flight cancellation, compaction, `curl` HTTPS, `managed-pi.mjs`, and release signing/packaging determinism. |
| [tier-4-02-desktop-rust-and-ui-medium-tightening.md](./tier-4-02-desktop-rust-and-ui-medium-tightening.md) | P2 | Tier 4 (Desktop) | Bound Rust HTTP response reads, modernize `oauth_callback`/`server_terminal`/`server_lifecycle`, fix Obj-C FFI/null guards & `server_diagnostic_text` redactor, fix `RecoveryInvestigation` default mode, `MessageQueueTray` UX bugs, cross-server Composer/Settings bleed, `TerminalController` deadlock, `live.ts` tombstones, shortcut hijacking, blocking `confirm()`, render mutations, upload UX, and Low hygiene fixes. |
| [tier-4-03-dependencies-hygiene-and-documentation-sync.md](./tier-4-03-dependencies-hygiene-and-documentation-sync.md) | P2 | Tier 4 (Deps/Hygiene) | Resolve all 6 desktop `npm audit` vulnerabilities (5 High `zod`, 1 Moderate `dompurify`), scrub committed personal hostnames/paths/IPs, retire stale broken operator scripts and huge tracked mocks, add `.venv/` to `.gitignore`, and sync `README.md` with actual code. |

---

## Recommended Execution Order

1. **Immediate Stop-Ship Security & Broken v2 Paths:** `tier-0-01` → `tier-0-02` → `tier-1-01` → `tier-1-02` → `tier-0-03` → `tier-0-04` → `tier-0-05`
2. **Stability, Green Tests & High Security:** `tier-1-03` → `tier-1-04` → `tier-1-05` → `tier-2-01` → `tier-2-02` → `tier-2-03` → `tier-2-04`
3. **Performance, Scale & Polish:** `tier-3-01` → `tier-3-02` → `tier-3-03` → `tier-4-01` → `tier-4-02` → `tier-4-03`
