# Tier 0 — Spec 04: Harden Standalone Browser Container Deployment (S-12)

- **Tier / Priority:** Tier 0 — P0 (Stop-Ship Security & Production Readiness)
- **Category:** Security (CSWSH, Root Container Execution, Supply-Chain Integrity) & Production Readiness (Zombie Leaks, Profile Corruption, Silent Crash)
- **Findings Covered:** S-12
- **Affected Files:**
  - `deploy/browser-container/Dockerfile` (lines 1–26)
  - `deploy/browser-container/docker-compose.yml` (lines 1–16)
  - `deploy/browser-container/entrypoint.sh` (lines 1–33)

---

## 1. How the Current Code Works & Why It Is a Critical Security & Reliability Risk

**Current code:**
`deploy/browser-container/Dockerfile:1, 14-19, 25-26`:
```dockerfile
FROM ubuntu:24.04
...
    && wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y ./google-chrome-stable_current_amd64.deb \
    && rm -f google-chrome-stable_current_amd64.deb \
...
RUN pip3 install --break-system-packages "mss>=9.0.1,<11" "pillow>=10.4.0,<12" "websockets>=13.0,<16"
```
`deploy/browser-container/entrypoint.sh:9-33`:
```bash
Xvfb :99 -screen 0 "${WIDTH}x${HEIGHT}x24" -ac -nolisten tcp &
sleep 1
openbox &
sleep 0.5
google-chrome-stable \
  --user-data-dir=/data/chrome-profile \
  --no-sandbox \
  --disable-dev-shm-usage \
  --password-store=basic \
  ...
  "${START_URL}" &
x11vnc -display :99 -forever -shared -rfbport 5900 -listen 127.0.0.1 -nopw -noxdamage -bg
websockify --web=/usr/share/novnc/ 0.0.0.0:6080 127.0.0.1:5900 &
exec tail -f /dev/null
```
`deploy/browser-container/docker-compose.yml:1-16`:
```yaml
services:
  outpost-browser:
    ...
    ports:
      - "127.0.0.1:6080:6080"
    volumes:
      - ./chrome-profile:/data/chrome-profile
```

**Why this is a critical security and production-readiness risk:**
1. **Cross-Site WebSocket Hijacking (CSWSH) on port 6080:** Binding port `6080` to `127.0.0.1` does **not** protect against browser-based attacks! Browsers allow any website on the Internet to open `new WebSocket("ws://127.0.0.1:6080/websockify")`. Because `websockify` has zero authentication and zero `Origin` validation and fronts `x11vnc -nopw`, any malicious webpage visited on the host machine can immediately take full interactive keyboard/mouse control of the containerized Chrome and access every logged-in account and cookie in `./chrome-profile`. Additionally, `0.0.0.0:6080` exposes unauthenticated VNC to every sibling container on the Docker bridge network.
2. **Root execution + `--no-sandbox` + zero container limits:** `Dockerfile` has no `USER` directive (every daemon and Chrome runs as UID 0, writing root-owned files into host `./chrome-profile`). `docker-compose.yml` omits `mem_limit`, `cpus`, `pids_limit`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, and `HEALTHCHECK`, allowing a runaway tab to OOM-kill the host and maximizing container-breakout impact.
3. **Supply-chain / reproducibility exposure:** `ubuntu:24.04` is unpinned (no `@sha256:` digest); `google-chrome-stable_current_amd64.deb` is downloaded as a mutable floating binary with zero GPG or SHA-256 check (even though `gnupg` is installed on line 12 and never used); `pip3 install` ignores `server/browser-engine/uv.lock` and pulls floating version ranges without hashes or `--no-cache-dir`.
4. **PID 1 `exec tail -f /dev/null` corruption & silent failures:**
   - `tail -f /dev/null` never reaps zombie processes spawned by Chrome helpers.
   - `tail` ignores/drops graceful `SIGTERM` forwarding to Chrome, so `docker stop` stalls 10 seconds and then `SIGKILL`s Chrome mid-write, corrupting `/data/chrome-profile` SQLite databases and leaving stale `SingletonLock` and `/tmp/.X99-lock` files that break the next startup.
   - If `Xvfb`, `openbox`, `Chrome`, `x11vnc`, or `websockify` dies, `tail -f /dev/null` stays alive forever — reporting `healthy`/`running` and completely defeating `restart: unless-stopped`.
   - `"${START_URL}"` without `--` allows Chrome CLI flag injection if `START_URL` starts with `-`.

---

## 2. What Needs to Be Tightened (Exact Implementation Specification)

1. **`deploy/browser-container/Dockerfile`:**
   - Pin the base image by digest (`FROM ubuntu:24.04@sha256:...`).
   - Install Google Chrome from Google's GPG-signed APT repository (`signed-by=/usr/share/keyrings/google-chrome.gpg`) at a pinned version (or verify exact SHA-256 against `runtime-pins.json`).
   - Install Python dependencies strictly from `server/browser-engine/uv.lock` (`uv sync --frozen --no-dev`) instead of unpinned `pip3 install`, and purge `wget`, `gnupg`, and APT/pip caches in the same layer.
   - Create a dedicated non-root user (`browser`, UID 10001) and switch via `USER browser`.
   - Deploy `/etc/opt/chrome/policies/managed/outpost.json` blocking `file://*`, `chrome://*`, `devtools://*`, `javascript:*` and disabling password manager (`PasswordManagerEnabled: false`).
   - Add a real `HEALTHCHECK` verifying `Xvfb`/Chrome/VNC readiness.
2. **`deploy/browser-container/entrypoint.sh`:**
   - Validate `START_URL` strictly matches `^https?://` and pass `-- "${START_URL}"` to Chrome.
   - Generate per-container `XAUTHORITY` (`0600`) and remove `-ac` from `Xvfb`.
   - Clean verified-stale `/tmp/.X99-lock` and `SingletonLock` only when the recorded PID is dead.
   - Replace `sleep 1` / `sleep 0.5` with active readiness waits on `/tmp/.X11-unix/X99`.
   - Remove `-nopw` and unauthenticated `websockify`: require a mounted password/token secret (e.g., `OUTPOST_VNC_PASSWORD_FILE` with `x11vnc -passwdfile`) and enforce strict `Origin` checking (or expose VNC only over an authenticated Outpost gateway proxy, not raw `websockify`).
   - Replace `exec tail -f /dev/null` with a real trap-based process supervisor (with `init: true` in compose) that forwards `SIGTERM`/`SIGINT` to Chrome first (waiting up to 8s to flush profile DBs) and exits non-zero immediately if any critical child (`Xvfb`, `Chrome`, `x11vnc`) dies.
3. **`deploy/browser-container/docker-compose.yml`:**
   - Add `init: true`, `cap_drop: [ALL]`, `mem_limit: 2g`, `cpus: "2.0"`, `pids_limit: 512`, `shm_size: 512m` (and Chrome's seccomp profile so `--no-sandbox` can be dropped).
   - Remove unauthenticated `websockify` port publishing unless authentication + origin enforcement is configured.

---

## 3. Verification & Acceptance Criteria

- [ ] `docker build` succeeds cleanly with pinned image digest, GPG/SHA-verified Chrome, `uv.lock` Python install, and non-root `USER`.
- [ ] `id -u` inside container returns non-zero UID (`10001`); `ps` shows Chrome running without `--no-sandbox` (under Chrome seccomp profile) and `Xvfb` without `-ac`.
- [ ] Opening a cross-origin WebSocket from an untrusted `Origin: https://evil.example` (or without credentials) to port `6080` is rejected (`401`/`403`).
- [ ] Killing Chrome inside the container causes PID 1 to exit non-zero within 2 seconds; `docker stop` terminates cleanly in <5 seconds without leaving corrupt SQLite DBs or stale locks.
