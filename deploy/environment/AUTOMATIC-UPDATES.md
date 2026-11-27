# Server Updates (v2)

Outpost uses a **server-owned atomic updater** (`outpost-ctl`) driven by **prebuilt releases pushed from your Mac** (either in-app over the authenticated server connection or via CLI over SSH).

## How it works

1. **Build once on your Mac** (`scripts/package-host-release.mjs` + `scripts/sign-releases.mjs`):
   - Compiles `server/**/*.ts` to plain ESM JavaScript (`server/**/*.js`) — no `tsx` or `typescript` required on the server.
   - Bundles production-only `node_modules` (cached locally under `.outpost/release-deps-cache/`).
   - Signs `host-release.json` with the existing Ed25519 publisher key in macOS Keychain (`dev.outpost.release-signing` / `publisher-v1`).
2. **Push from Outpost.app (connected deployment) or CLI**:
   - **In-app**: When connected, **Settings → Servers → your server → Server updates** compares the server's active release against the release bundled in `Outpost.app`. Clicking **Update server** (or enabling **Auto-update when connected**) streams `host-release.tar.gz` + signed `host-release.json` directly to `POST /v2/update/apply` over your existing authenticated connection — **no SSH password dialogs, no `sudoers`, no local Mac journals**.
   - **CLI (dev / direct push)**:
     ```sh
     node scripts/deploy-server.mjs user@host
     ```
3. **Server-side execution (`/usr/local/bin/outpost-ctl`)**:
   - Triggered over the root-owned systemd socket `/run/outpost-updater/control.sock` (`outpost-updater.socket` → `outpost-update.service`).
   - Verifies the Ed25519 publisher signature against `/etc/outpost-native/publisher.pub` and exact archive SHA-256.
   - Extracts into `/opt/outpost-native/releases/<releaseId>` (~2–4 seconds, zero `npm ci`, zero `apt-get`).
   - On browser-enabled servers, checks the configured browser and X11 dependencies before draining work. Missing packages or a broken browser stop the update and appear in Server updates with the required repair.
   - Requests a brief in-memory soft drain (`POST http://127.0.0.1:<port>/internal/drain`, **never** writes sticky maintenance holds to SQLite).
   - Applies the managed Chrome policy, atomically swaps `/opt/outpost-native/current`, and restarts `outpost-native-worker`, `outpost-native-coordinator`, and (if enabled) `outpost-native-host`. Systemd units and `.env` files use `/opt/outpost-native/current` and `/opt/outpost-native/runtimes/node`.
   - Verifies coordinator, worker, and host health + stable PIDs.
   - **On failure**: captures the last 60 lines of `journalctl`, automatically flips `/opt/outpost-native/current` back to the previous release, restarts services, and records the real error + log tail in `/var/lib/outpost-native/update/status.json` (displayed directly in the desktop UI).
   - Prunes old releases, retaining the 3 most recent (including `current` and `previous`).

## One-time migration for existing live servers

To convert an existing native server cleanly without touching tasks, chats, credentials, paired devices, or Chrome profiles:

- **In-app (recommended)**: Rebuild `Outpost.app` (`./desktop/build-mac.sh`), open **Settings → Server update** for your connected server, and click **Migrate & update server**. If your server uses sudo with a password, macOS prompts once; after that, future updates push over the connected session with zero SSH/sudo prompts.
- **CLI fallback** (for headless/URL-only connections without a saved SSH setup):
  ```sh
  npm run migrate:updater -- user@host
  ```

This clears any stuck legacy SQLite holds, moves Node and browser venv into `/opt/outpost-native/runtimes/`, updates systemd units and `.env` files to use `/opt/outpost-native/current`, installs `outpost-ctl` + `outpost-updater.socket`, removes legacy `/etc/sudoers.d/outpost-update` and `/usr/local/lib/outpost-updater`, and deploys the current prebuilt v2 release.

A v2 server running an older updater installs the bundled updater after its first successful update. To apply the browser policy and run the new dependency checks on that same release, reapply the signed release with the CLI.

## Server CLI quick reference

```sh
sudo outpost-ctl status
sudo outpost-ctl apply /tmp/host-release.tar.gz --manifest /tmp/host-release.json
sudo outpost-ctl rollback
journalctl -u outpost-update.service -n 100
```
