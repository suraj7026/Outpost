# Tier 4 — Spec 03: Dependency Vulnerabilities, Credential/Host Scrubbing, Repo Hygiene & Documentation Sync

- **Tier / Priority:** Tier 4 — P2 (Security Hygiene, Supply Chain & Maintainability)
- **Category:** Supply Chain / Dependencies, Privacy/Repo Hygiene & Documentation Accuracy
- **Affected Files:**
  - `desktop/package.json` & `desktop/package-lock.json` (`@a2ui/react`, `@a2ui/web_core`, `@a2ui/markdown-it`, `zod`, `dompurify`)
  - Hardcoded personal hostnames / paths / IPs:
    - `server/operations/hosts.ts` (line 15)
    - `deploy/agent/coordinator-patch.json` (line 21), `deploy/agent/install.sh` (line 5), `deploy/agent/network.yaml` (line 14), `deploy/agent/render-hosts.mjs` (line 8), `deploy/agent/verify-live.ts` (lines 23, 42)
    - `scripts/outpost2_admin_session.py` (lines 67–314), `scripts/outpost2_install_broker.py` (lines 23–35), `scripts/recover-outpost2-native.command` (line 5)
    - `desktop/src-tauri/src/server_setup_install_operator.rs` (lines 15–54), `desktop/src-tauri/src/server_restart_operator.rs` (lines 15–21, 454, 664–729)
  - Obsolete scripts, comments & tracked bloat:
    - `scripts/qualify-setup-restart.py`, `scripts/outpost2_install_broker.py`, `scripts/outpost2_admin_session.py`, `deploy/environment/host_install.py` (line 515)
    - `.gitignore` (missing `.venv/`)
    - `mock/review-workspace/in-app.html` (11.6 MB), `mock/workspace-consistency/index.html` (9.7 MB), duplicate `GoogleSansFlex.woff2` copies (3 × 1.45 MB)
  - Docs & Legacy Protocol Default:
    - `README.md` (lines 71–73), `deploy/agent/README.md`
    - `server/environment/contracts.ts` (line 7), `server/main.ts` (line 39)

---

## 1. Resolve All 6 Desktop `npm audit` Vulnerabilities (5 High, 1 Moderate)

### Current Verified Audit Output

Running `npm --prefix desktop audit` reports **6 vulnerabilities (5 High, 1 Moderate)**:
- **5 High (`zod < 4.6.6`, GHSA-mrhx-c7xc-m3w5):** Pulled in transitively by `@a2ui/react` and `@a2ui/web_core` (used exclusively by the `#a2ui` developer preview route!).
- **1 Moderate (`dompurify <= 3.4.16`, 6 XSS/sanitization bypass advisories: GHSA-55q2-fjhq-7xh7, GHSA-c2j3-45gr-mqc4, GHSA-6688-9rhm-gjv2, GHSA-c6gr-qvv4-5v3f, GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr):** Pulled in transitively by `@a2ui/markdown-it`.

### What Needs to Be Tightened

1. **Remove `@a2ui/*` from production `dependencies` in `desktop/package.json`:**
   - Either remove the unused prototype `#a2ui` preview completely, **or** move `@a2ui/*` into `devDependencies` (gated strictly behind `import.meta.env.DEV` as specified in `tier-3-03`) AND add npm `overrides` pinning `zod >= 4.6.6` and `dompurify >= 3.4.17` (or latest patched release) in `desktop/package.json`, then regenerate `desktop/package-lock.json`.
2. **Enforce clean audits in CI:** Add `npm audit --omit=dev --audit-level=moderate` for both root and `desktop/` packages.

---

## 2. Scrub Committed Personal Hostnames, SSH Paths & Private LAN IPs

### Current Findings

Personal developer infrastructure details (`surajhomeserver`, `surajhomeserver2`, `surajadmin2`, local `/Users/...` SSH key paths, and LAN IP `192.168.1.37`) are hardcoded directly in tracked production source, deploy configs, operator tests, and scripts:

| File | Lines | Hardcoded Personal Data |
|---|---|---|
| `server/operations/hosts.ts` | 15 | Personal host / LAN default |
| `deploy/agent/coordinator-patch.json` | 21 | Personal hostname / IP |
| `deploy/agent/install.sh` | 5 | Personal hostname / path |
| `deploy/agent/network.yaml` | 14 | Private LAN IP `192.168.1.37` |
| `deploy/agent/render-hosts.mjs` | 8 | Personal hostname / IP |
| `deploy/agent/verify-live.ts` | 23, 42 | Personal hostname / SSH target |
| `scripts/outpost2_admin_session.py` | 67–314 | `surajhomeserver2` / `surajadmin2` / personal paths |
| `scripts/outpost2_install_broker.py` | 23–35 | Personal host / key paths |
| `scripts/recover-outpost2-native.command` | 5 | Personal host / paths |
| `desktop/src-tauri/src/server_setup_install_operator.rs` | 15–54 | Personal host / user / key paths |
| `desktop/src-tauri/src/server_restart_operator.rs` | 15–21, 454, 664–729 | Personal host / user / key paths |

### Why This Is a Risk

1. Leaks private home-lab topology, usernames, and local paths into shipped binaries and public/shared repositories (note that Rust files inside `desktop/src-tauri/src/` can embed strings into compiled binaries if not strictly `#[cfg(test)]`!).
2. Causes operator tools and tests to silently point at the author's personal machine instead of failing loudly when environment variables are unset.

### What Needs to Be Tightened

- Replace every hardcoded hostname, username, SSH key path, and LAN IP with **required environment variables** (e.g., `OUTPOST_TEST_HOST`, `OUTPOST_TEST_USER`, `OUTPOST_TEST_SSH_KEY`, `OUTPOST_HOST_IP`) or RFC 2606/5737 documentation placeholders (`example.invalid`, `192.0.2.10`, `outpost-admin`) in examples and templates.
- Verify no personal strings exist in any `desktop/src-tauri/src/` non-test code (`git grep -iE 'suraj|192\.168\.1\.37'`).

---

## 3. Retire Obsolete Operator Scripts, Fix `.gitignore` & Trim Tracked Binary/Mock Bloat

### Current Findings

1. **Broken/obsolete scripts & stale comments:**
   - `scripts/qualify-setup-restart.py` references deleted `scripts/repair-outpost2-browser.py` and `server/browser-engine/launch.py`.
   - `scripts/outpost2_install_broker.py`, `scripts/outpost2_admin_session.py`, and `scripts/recover-outpost2-native.command` are one-off migration helpers tied to personal machines.
   - `deploy/environment/host_install.py:515` contains dangling comments referencing the removed `host_update` flow.
2. **Missing `.venv/` in `.gitignore`:**
   - `server/browser-engine/.venv/` is currently ignored only in local `.git/info/exclude`, NOT in tracked `.gitignore` — any fresh clone that runs `uv sync` will accidentally stage thousands of `.venv` files!
3. **25.6+ MB of tracked static bloat:**
   - `mock/review-workspace/in-app.html` (**11.6 MB**) and `mock/workspace-consistency/index.html` (**9.7 MB**) are giant single-file mock dumps tracked directly in Git.
   - `GoogleSansFlex.woff2` (1.45 MB) is duplicated in **3 places** inside the repository (~4.35 MB for one font file).

### What Needs to Be Tightened

- Delete or archive obsolete `outpost2_*` scripts (and either update `qualify-setup-restart.py` to v2 or delete it) and clean up dangling `host_update` comments in `host_install.py:515`.
- Add `.venv/` and `**/.venv/` to the root `.gitignore`.
- Remove the 21.3 MB static HTML mock dumps (`mock/review-workspace/in-app.html`, `mock/workspace-consistency/index.html`) or move them out of Git into a separate design archive, and deduplicate `GoogleSansFlex.woff2` to a single subsetted source file.

---

## 4. Synchronize Documentation & Retire Legacy Protocol v1 Default

### Current Findings

1. **`README.md:71-73` is factually out of date:**
   - Line 71 claims: *"scheduled task mode defaults to `full_control`"* — the actual code (`server/tasks/tasks.ts`, `server/scheduler/scheduler.ts`) now defaults to **`auto`**.
   - Line 73 claims: *"Calendar cron expressions are not wired into the scheduler"* — `server/scheduler/calendar.ts` and `scheduler.ts` **do** wire calendar cron expressions.
2. **`deploy/agent/README.md`:** Still documents insecure plaintext HTTP `host-executor` setup on `0.0.0.0` (must be updated alongside `tier-2-01` S-19 mTLS/loopback hardening).
3. **Legacy Protocol v1 Default (`server/environment/contracts.ts:7`, `server/main.ts:39`):**
   - `OUTPOST_ALLOW_LEGACY_PROTOCOL` defaults to `'true'` when unset in code (even though `host_install.py:758` explicitly writes `'false'` for new installs). Once v2 rollout is complete, flip the code default to **`false`** (fail-closed) so standalone/dev/K8s deployments never accidentally expose unpinned v1 routes.

### What Needs to Be Tightened

- Update `README.md:71-73` to accurately document the `'auto'` default task/schedule mode, calendar cron support, v2 self-updater (`outpost-ctl`), and `chrome-x11-v1` browser engine.
- Update `deploy/agent/README.md` to document loopback/mTLS requirements and secret volume mounts.
- Flip `OUTPOST_ALLOW_LEGACY_PROTOCOL` default from `true` to `false` in `server/environment/contracts.ts:7` and `server/main.ts:39` (requiring explicit `OUTPOST_ALLOW_LEGACY_PROTOCOL=true` opt-in for legacy v1 clients).

---

## 5. Verification & Acceptance Criteria

- [ ] `npm audit` (root) and `npm --prefix desktop audit` (or `--omit=dev`) report **0 vulnerabilities**.
- [ ] `git grep -iE 'surajhomeserver|surajadmin2|192\.168\.1\.37'` returns **0 matches** across tracked files.
- [ ] `.gitignore` includes `.venv/` and `git status` stays clean after `uv sync` in `server/browser-engine/`.
- [ ] Duplicate `GoogleSansFlex.woff2` files and 21.3 MB mock HTML dumps are removed.
- [ ] `README.md` accurately matches the implemented `'auto'` default and calendar cron scheduler; `OUTPOST_ALLOW_LEGACY_PROTOCOL` defaults to `false` with an explicit unit test.
