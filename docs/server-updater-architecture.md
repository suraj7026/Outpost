# Outpost Server Updater (v2) — Complete Technical Deep Dive

> **Who this guide is for:** Anyone who wants to understand **every single piece** of how Outpost packages, signs, transfers, installs, verifies, and rolls back server updates — **assuming zero prior background** in Linux administration, `systemd`, cryptography, Unix sockets, or distributed systems. Every concept is explained from first principles alongside the exact files, byte limits, permissions, protocols, and design trade-offs in this codebase.

---

## Table of Contents

1. [The Big Picture: Why Updating a Live Server Is Hard](#1-the-big-picture-why-updating-a-live-server-is-hard)
2. [End-to-End Architecture Overview](#2-end-to-end-architecture-overview)
3. [Foundational Concepts Explained From Scratch](#3-foundational-concepts-explained-from-scratch)
   - [3.1 Linux Processes, Users, and Root Privilege](#31-linux-processes-users-and-root-privilege)
   - [3.2 Linux File Permissions & Ownership (`0600`, `0644`, `0660`, `0755`)](#32-linux-file-permissions--ownership-0600-0644-0660-0755)
   - [3.3 Symbolic Links (Symlinks) & Atomic `rename(2)`](#33-symbolic-links-symlinks--atomic-rename2)
   - [3.4 Cryptography: SHA-256, Ed25519, Replay Protection & Constant-Time Checks](#34-cryptography-sha-256-ed25519-replay-protection--constant-time-checks)
   - [3.5 `systemd` & Unix Domain Socket Activation](#35-systemd--unix-domain-socket-activation)
   - [3.6 Loopback (`127.0.0.1`) & SSH Port Forwarding (Tunnels)](#36-loopback-127001--ssh-port-forwarding-tunnels)
4. [Server Filesystem Layout (Code vs. Config vs. User Data)](#4-server-filesystem-layout-code-vs-config-vs-user-data)
5. [Phase 1: Building & Signing a Prebuilt Release on Your Mac](#5-phase-1-building--signing-a-prebuilt-release-on-your-mac)
6. [Phase 2: Delivering the Update (Mac → Server)](#6-phase-2-delivering-the-update-mac--server)
   - [6.1 Path A: In-App Connected Push (Day-to-Day, Zero SSH/Sudo)](#61-path-a-in-app-connected-push-day-to-day-zero-sshsudo)
   - [6.2 Path B: One-Shot Migration for Pre-v2 Live Servers (In-App or CLI)](#62-path-b-one-shot-migration-for-pre-v2-live-servers-in-app-or-cli)
   - [6.3 Path C: Direct SSH CLI Push for Development](#63-path-c-direct-ssh-cli-push-for-development)
7. [Phase 3: Crossing the Privilege Boundary (Unprivileged Coordinator → Root Updater)](#7-phase-3-crossing-the-privilege-boundary-unprivileged-coordinator--root-updater)
8. [Phase 4: Inside `outpost-ctl` — The 12-Step Atomic Update Transaction](#8-phase-4-inside-outpost-ctl--the-12-step-atomic-update-transaction)
9. [Phase 5: Desktop App State, Restart-Resilient Polling & Auto-Update](#9-phase-5-desktop-app-state-restart-resilient-polling--auto-update)
10. [Security Model & Threat Matrix](#10-security-model--threat-matrix)
11. [Real-World Failure Modes Caught During Live Rollout](#11-real-world-failure-modes-caught-during-live-rollout)
12. [Operations & Troubleshooting Reference](#12-operations--troubleshooting-reference)

---

## 1. The Big Picture: Why Updating a Live Server Is Hard

Imagine trying to swap the engine of a car without losing anything in the trunk, without leaving the car stranded on the side of the road if the new engine doesn't start, and without handing the car keys to untrusted passengers.

On a real Linux server running Outpost, there are **three continuously running background programs** (called **services** or **daemons**):

| Service Name | Linux User | Port (Local Only) | What It Does |
| --- | --- | --- | --- |
| `outpost-native-coordinator.service` | `outpost-coord` (unprivileged) | `127.0.0.1:4518` | The brain/API gateway: talks to your Mac app, stores tasks/chats in SQLite, manages browser sessions and device authentication. |
| `outpost-native-worker.service` | `outpost-pi` (unprivileged) | `127.0.0.1:4520` | The Pi agent worker: runs AI model turns, executes tools inside workspaces, manages model provider credentials. |
| `outpost-native-host.service` *(optional, full-control mode)* | `root` (full admin) | `127.0.0.1:4519` | The authenticated root executor: runs explicit full-control system commands when enabled. |

### Why the old (v1) update architecture broke constantly
In v1, the **Mac app** tried to micromanage the entire Linux update over SSH:
1. **Building on the server**: It shipped raw TypeScript source code and ran `npm ci` + `tsx` on the server itself. Slow networks, npm registry hiccups, memory limits, or permission quirks caused updates to fail or take minutes.
2. **Client-orchestrated state machine**: The Mac kept a local "update journal" and drove multi-step remote Python scripts over SSH. If your Mac slept, Wi-Fi blinked, or a dialog timed out, the Mac and server disagreed on reality.
3. **Hardcoded release hashes everywhere**: Every systemd unit file and `.env` file contained paths like `/opt/outpost-native/releases/host-abc123.../server/main.ts`. Updating meant rewriting config files, managing backups, and coordinating restarts across multiple files.
4. **Fragile privilege escalation**: It relied on custom `/etc/sudoers.d/outpost-update` rules and multi-file Python dispatchers under `/usr/local/lib/outpost-updater`.
5. **Sticky database maintenance locks**: Pausing the server wrote persistent "maintenance hold" rows into SQLite (`ledger.sqlite`). If an update aborted at the wrong moment, the server stayed stuck in maintenance mode even after a reboot.

### The v2 design principle
> **Build once on your Mac. Push a cryptographically signed, ready-to-run bundle. Let the Linux server own its entire update, verification, and rollback lifecycle atomically.**

- **Zero compilation or `npm install` on the server**: The Mac compiles TypeScript to plain JavaScript and bundles production `node_modules` once (~31 MiB compressed). Extracting it on Linux takes ~2–3 seconds.
- **Static configuration**: All config files and systemd units point exclusively to `/opt/outpost-native/current` (a symbolic link) and `/opt/outpost-native/runtimes/` (shared Node & Python). Updating never edits your `.env` files or user settings.
- **Server is the single source of truth**: One standalone zero-dependency script (`/usr/local/bin/outpost-ctl`) runs as `root`, tracks progress in `/var/lib/outpost-native/update/status.json`, and survives Mac disconnects or coordinator restarts.
- **No SSH or `sudo` for day-to-day updates**: Once a server is on v2, `Outpost.app` uploads the signed bundle over your existing encrypted Mac↔Server connection.
- **No sticky locks**: Draining in-flight tasks happens purely in memory (RAM). If anything crashes or reboots, the server comes back clean automatically.
- **Self-healing rollback with real logs**: If the new release fails health checks on *any* of the 3 services, `outpost-ctl` captures the last 60 lines of `journalctl`, flips the symlink back to the previous release, restarts services, verifies recovery, and displays the exact error + logs right inside `Outpost.app`.

---

## 2. End-to-End Architecture Overview

### High-level component flow

```mermaid
flowchart TD
    subgraph MAC["Your Mac (Build & Control Plane)"]
        SRC["Repo Source (server/**/*.ts)"] --> PKG["package-host-release.mjs\nCompile TS→JS + Prod node_modules + Smoke Test"]
        PKG --> SIGN["sign-releases.mjs\nEd25519 Publisher Signature (macOS Keychain)"]
        SIGN --> APP["Outpost.app Bundle\nResources/host-release.tar.gz + host-release.json"]
        APP --> UI["React UI (RuntimeSettings.tsx)\n1-Click Update / Rollback / Auto-update"]
        UI --> RUST["Rust Backend (server_update.rs + transport.rs)\nReads & SHA-256 verifies bundled archive"]
    end

    subgraph NET["Encrypted Transport"]
        TUN["Pinned SSH Loopback Tunnel\n127.0.0.1:local → 127.0.0.1:4518"]
    end

    subgraph SERVER["Your Linux Server (Execution & Data Plane)"]
        COORD["outpost-native-coordinator (user: outpost-coord)\nPOST /v2/update/apply\nVerifies Device Ed25519 + Streams to disk + Checks SHA-256"]
        INC["/var/lib/outpost-native/update/\nincoming.tar.gz + incoming.json"]
        SOCK["systemd Socket\n/run/outpost-updater/control.sock\n0660 root:outpost-coord"]
        TRIG["outpost-updater@.service (root)\noutpost-ctl trigger"]
        UPD["outpost-update.service (root)\noutpost-ctl apply --from-incoming"]
        CTL["Atomic Swap & Health Verify\nEd25519 PubKey Verify → Extract → Soft Drain\n→ Atomic Symlink Swap → Restart → Health Check\n→ Auto-Rollback on Failure"]
        SVCS["Running Services\nCoordinator (:4518) + Worker (:4520) + Host (:4519)"]
        STAT["/var/lib/outpost-native/update/status.json\nSingle Source of Truth"]
    end

    RUST -->|"POST /v2/update/apply\nRaw binary stream + Ed25519 headers"| TUN
    TUN --> COORD
    COORD -->|"Streaming write + SHA-256"| INC
    COORD -->|"JSON: {action: apply}"| SOCK
    SOCK -->|"Socket activation"| TRIG
    TRIG -->|"systemctl start --no-block"| UPD
    UPD --> CTL
    CTL -->|"Verify & swap /opt/outpost-native/current"| SVCS
    CTL --> STAT
    STAT -->|"Polled via update.status query"| COORD
```

### Timeline of a 1-click update (~5–8 seconds total on the server)

```mermaid
sequenceDiagram
    participant User as Mac App (React + Rust)
    participant Coord as Coordinator (:4518, outpost-coord)
    participant Sock as systemd Socket (root)
    participant Ctl as outpost-ctl (root, outpost-update.service)
    participant Svcs as Worker / Coordinator / Host

    User->>Coord: POST /v2/update/apply (Ed25519 headers + 31 MiB raw .tar.gz)
    Coord->>Coord: Verify Device Ed25519 + ReplayCache + Stream SHA-256 to incoming.tar.gz
    Coord->>Sock: Connect /run/outpost-updater/control.sock → {"action":"apply"}\n
    Sock->>Ctl: Activate outpost-updater@.service → systemctl start --no-block outpost-update.service
    Sock-->>Coord: {"ok":true,"started":true}
    Coord-->>User: HTTP 202 Accepted
    Note over User: Begins polling update.status every 2s (tolerates brief restart disconnect)
    Ctl->>Ctl: Quarantine tarball (0700 root dir) + Verify Ed25519 Publisher Signature
    Ctl->>Ctl: Extract to /opt/outpost-native/releases/.staging-... + Link shared Node & browser-venv
    Ctl->>Coord: POST 127.0.0.1:4518/internal/drain (Bearer worker-token)
    Coord-->>Ctl: {"idle":true} (in-memory only, never writes SQLite)
    Ctl->>Ctl: Atomic rename() swap of /opt/outpost-native/current symlink
    Ctl->>Svcs: systemctl restart worker, coordinator, host
    Ctl->>Svcs: Poll :4518/v2/environment, :4520/v1, :4519/health + stable PID window
    alt All Services Healthy
        Ctl->>Ctl: Update installation.json + Self-update /usr/local/bin/outpost-ctl + Prune old releases (keep 3)
        Ctl->>Ctl: Write status.json (state: "succeeded")
    else Any Service Fails Health Check
        Ctl->>Ctl: Capture last 60 lines of journalctl
        Ctl->>Ctl: Flip /opt/outpost-native/current back to previous release
        Ctl->>Svcs: systemctl restart worker, coordinator, host + Verify previous release healthy
        Ctl->>Ctl: Delete broken release + Write status.json (state: "rolled_back", error, logTail)
    end
    User->>Coord: query update.status
    Coord-->>User: Returns status.json → UI shows "Your server is up to date" (or rollback error + logs)
```

---

## 3. Foundational Concepts Explained From Scratch

If you already know Linux internals and cryptography well, feel free to skim this section. Otherwise, reading this gives you every mental tool needed to understand *why* every single line of the updater was written the way it was.

### 3.1 Linux Processes, Users, and Root Privilege

On Linux, every running program is a **process** with a numeric **PID** (Process ID) and runs under a specific **user account** (**UID** = User ID) and **group** (**GID** = Group ID).

- **`root` (UID `0`)** is the superuser. A `root` process can modify `/opt`, `/etc`, `/usr/local/bin`, install software, and start/stop system services via `systemd`.
- **Unprivileged service users** (`outpost-coord`, `outpost-pi`) are restricted accounts that have **no login shell** and can **only** read/write the specific directories explicitly granted to them.

**Why Outpost separates users (Principle of Least Privilege):**
- `outpost-native-coordinator.service` handles incoming network/HTTP requests, JSON parsing, and Chrome browser control. We intentionally run it as `outpost-coord` with strict `systemd` sandbox flags:
  - `ProtectSystem=strict`: Makes the entire filesystem (`/usr`, `/opt`, `/etc`, `/boot`) **read-only** to the coordinator.
  - `ProtectHome=yes`: Hides `/home` and `/root` completely.
  - `NoNewPrivileges=yes`: Tells the Linux kernel to permanently block this process (and any child process it spawns) from **ever** gaining extra privileges — even via `sudo` or setuid binaries!
  - `ReadWritePaths=/var/lib/outpost-native/coordinator /var/lib/outpost-native/workspaces /var/lib/outpost-native/update /run/outpost-updater`: Whitelists the *exact* four folders the coordinator is allowed to write to.
- **Why this matters for updates:** Because `NoNewPrivileges=yes` is enabled on the coordinator, the coordinator **cannot run `sudo`** to update itself — and we *never want it to*. Even if a bug in the coordinator were ever exploited, an attacker still couldn't run arbitrary root commands. Instead, the coordinator can only drop a signed tarball into `/var/lib/outpost-native/update/` and ring a locked doorbell (`/run/outpost-updater/control.sock`).

---

### 3.2 Linux File Permissions & Ownership (`0600`, `0644`, `0660`, `0755`)

Every file and folder on Linux has an **owner** (a user), a **group**, and a 3-digit **octal permission mode** representing **Owner / Group / Others**:

- `4` = **Read** (`r`) — view file contents or list directory entries
- `2` = **Write** (`w`) — modify file or create/delete files in a directory
- `1` = **Execute** (`x`) — run a program/script, or *enter/traverse* a directory

Adding those numbers gives each digit:

| Octal Mode | Symbolic | Owner | Group | Everyone Else | Where Outpost Uses It & Why |
| --- | --- | --- | --- | --- | --- |
| `0600` | `rw-------` | Read + Write | Nothing | Nothing | Secrets (`coordinator.env`, `worker.env`, `host.env`, `worker-token`, `host-token`, SSH private keys). Only `root` or the exact service user can read them. |
| `0644` | `rw-r--r--` | Read + Write | Read | Read | Public config & systemd units (`publisher.pub`, `installation.json`, `*.service`, `status.json`). Anyone can read status; only `root` can modify. |
| `0660` | `rw-rw----` | Read + Write | Read + Write | Nothing | `/run/outpost-updater/control.sock` (`root:outpost-coord`). Allows **only** `root` and `outpost-coord` to connect to the updater trigger socket; blocks `outpost-pi` and all other users. |
| `0700` | `rwx------` | Read + Write + Exec | Nothing | Nothing | Temporary root quarantine folder (`/opt/outpost-native/releases/.staging-in-...`). Once `outpost-ctl` moves the tarball here, `outpost-coord` cannot see or tamper with it while signatures are verified. |
| `0755` | `rwxr-xr-x` | Read + Write + Exec | Read + Exec | Read + Exec | Directories & executables (`/usr/local/bin/outpost-ctl`, `/opt/outpost-native/releases/<id>`). Services can read and execute code, but only `root` can write/replace files. |

---

### 3.3 Symbolic Links (Symlinks) & Atomic `rename(2)`

#### What is a symbolic link?
A **symlink** is a tiny special file that acts like a pointer/shortcut to another path on disk:

```text
/opt/outpost-native/current  ──▶  /opt/outpost-native/releases/host-b72d1e0e9d6e1e6c43d2
/opt/outpost-native/previous ──▶  /opt/outpost-native/releases/host-7ed8ecd4f3d27ca6bce6
```

When systemd runs `/opt/outpost-native/current/server/main.js`, Linux automatically follows the `current` pointer to whichever release directory it currently targets.

#### Why copying files in-place is dangerous
Suppose you updated a server by running `cp -r new-code/* /opt/outpost-native/app/`:
- Halfway through copying 10,000 files, the server crashes or loses power. Now half the files are v1 and half are v2 — your server is broken and unbootable.
- Worse, while copying is in progress, running Node processes might dynamically import a v2 file alongside v1 code already loaded in memory.

#### Why deleting and recreating a symlink isn't atomic either
If you ran `rm /opt/outpost-native/current && ln -s /opt/outpost-native/releases/v2 /opt/outpost-native/current`:
- For a few microseconds between `rm` and `ln -s`, `/opt/outpost-native/current` **does not exist**. If systemd happened to auto-restart a crashed service during that window, it would fail with `ENOENT`.

#### How atomic symlink swapping (`atomicSymlink`) eliminates that window completely
In [deploy/environment/outpost-ctl.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/outpost-ctl.mjs#L85-L90):
1. Create a brand-new temporary symlink *in the same directory*:
   `/opt/outpost-native/.current.12345.tmp -> /opt/outpost-native/releases/host-b72d1e0e9d6e1e6c43d2`
2. Call POSIX `renameSync(tmp, '/opt/outpost-native/current')` (the Linux `rename(2)` system call).

POSIX guarantees that `rename(2)` within the same directory is **atomic**: the Linux kernel updates the directory entry in a single indivisible operation. Any other process reading `/opt/outpost-native/current` sees **either** the complete old release **or** the complete new release — **never** a missing link and **never** a half-extracted folder. We use the exact same temp-file-then-`renameSync` pattern (`atomicWriteFile`) for `status.json`, `installation.json`, `/usr/local/bin/outpost-ctl`, and systemd unit files so no file is ever half-written on a sudden power loss.

---

### 3.4 Cryptography: SHA-256, Ed25519, Replay Protection & Constant-Time Checks

Outpost uses four fundamental cryptographic tools (all built into Node's `node:crypto` and Rust's `ed25519-dalek` / `sha2` crates — zero custom crypto):

#### 1. SHA-256 (Cryptographic Fingerprint)
SHA-256 takes any amount of data (a 10-byte string or a 31 MiB `.tar.gz` archive) and computes a fixed 256-bit (64 hexadecimal character) digest.
- **Avalanche property**: Flipping even **1 single bit** in a 31 MiB file produces a completely unrecognizable SHA-256 hash.
- **Collision resistance**: It is computationally infeasible to craft a different file with the same SHA-256 hash.
- **How Outpost uses it**:
  - Content-addressing release IDs (`host-<first 20 hex chars of SHA-256>`).
  - Verifying `host-release.tar.gz` integrity on Mac before upload, on the server while streaming to disk, and again as `root` inside `outpost-ctl`.
  - Detecting whether `server/browser-engine/uv.lock` actually changed (skipping slow Python dependency reinstalls when identical).

#### 2. Ed25519 (Asymmetric Digital Signatures)
Unlike a shared password (where anyone who can verify a password can also forge one), **public-key cryptography** splits authority into a mathematically linked pair of keys:
- **Private Key (32 bytes, kept secret)**: Can *create* a 64-byte **signature** over any message.
- **Public Key (32 bytes, safe to share publicly)**: Can *verify* that a signature was created by the matching private key over those exact bytes, without ever being able to forge a signature.

**Outpost intentionally uses TWO completely separate Ed25519 keypairs for defense in depth:**

| Keypair | Where Private Key Lives | Where Public Key Lives | What It Proves |
| --- | --- | --- | --- |
| **1. Device Identity Key** | Your Mac's macOS Keychain (created when pairing your Mac to the server) | Server's SQLite `devices` table | *"This HTTP request (`POST /v2/update/apply`, `rollback`, queries) was genuinely sent by this paired Mac right now."* |
| **2. Release Publisher Key** | Your Mac's macOS Keychain (`dev.outpost.release-signing` / `publisher-v1`) | Server's root-owned `/etc/outpost-native/publisher.pub` (`0644`) | *"This 31 MiB release tarball and its manifest were genuinely built and signed by the Outpost release publisher."* |

**Why two keys instead of one?**
Even if an attacker somehow compromised the unprivileged `outpost-coord` service on the server and wrote a malicious `incoming.tar.gz` directly into `/var/lib/outpost-native/update/`, `outpost-ctl` (running as `root`) checks the tarball against `/etc/outpost-native/publisher.pub` (which `outpost-coord` cannot overwrite because it is root-owned `0644` inside read-only `/etc`). Without your Mac Keychain's private publisher key, the forged tarball is **immediately rejected** and never extracted or executed as root.

#### 3. Replay Protection (`issuedAt` + `ReplayCache`)
What if someone intercepted a valid signed `POST /v2/update/apply` HTTP request and re-sent those exact bytes an hour later?
- Every signed request includes a millisecond timestamp `issuedAt` inside the signed payload.
- The server rejects any request older or newer than **±5 minutes** (`REPLAY_WINDOW_MS = 300_000` ms) in [server/gateway/http.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/gateway/http.ts#L10-L60).
- Inside that 5-minute window, `ReplayCache` hashes `(version, operation, deviceId, signature, payload)` and stores its expiry in a bounded in-memory `Map` (max `10,000` entries). Re-sending the exact same signed request returns HTTP `409` (`replayed_request`).

#### 4. Constant-Time Comparison (`timingSafeEqual`)
When checking a secret bearer token (like the internal `worker-token` used by `POST /internal/drain`), a naive `a === b` string comparison stops at the very first mismatched character. Measuring nanosecond timing differences could theoretically leak bytes of the secret. Instead, Outpost hashes both the expected and supplied `Authorization` headers with SHA-256 (producing fixed 32-byte buffers) and compares them with `crypto.timingSafeEqual()`, which inspects every single byte in identical time regardless of where a mismatch occurs.

---

### 3.5 `systemd` & Unix Domain Socket Activation

#### What is `systemd`?
On Ubuntu and most modern Linux distributions, `systemd` is **PID 1** — the very first process started by the Linux kernel at boot. It manages all background services (`.service` files), restarts them if they crash (`Restart=on-failure`), enforces memory/CPU/filesystem sandboxes, captures all console logs into `journald` (viewed via `journalctl`), and starts services cleanly at boot.

#### What is a Unix Domain Socket?
Most people think of sockets as TCP/IP network connections (`IP:port`). A **Unix Domain Socket** (`AF_UNIX`) is a kernel-managed communication channel that exists **only as a path on the local filesystem** — in Outpost's case, `/run/outpost-updater/control.sock`:
- It is **completely unreachable from the network** (there is no IP address or TCP port).
- Access control is enforced directly by the Linux kernel using standard file ownership and permissions (`SocketUser=root`, `SocketGroup=outpost-coord`, `SocketMode=0660`).

#### What is Socket Activation?
Normally, if you want a privileged service to listen on a socket, you have to run a root daemon 24/7 sitting idle in memory waiting for connections. **systemd socket activation** avoids that completely:
1. You install a tiny `.socket` unit (`outpost-updater.socket`). `systemd` itself creates `/run/outpost-updater/control.sock` with mode `0660 root:outpost-coord` and listens on it (**0 MB extra RAM**).
2. When `outpost-coord` connects to `/run/outpost-updater/control.sock`, `systemd` immediately wakes up, accepts the connection (`Accept=yes`), spawns a fresh one-shot instance of `outpost-updater@.service` as `root`, and wires the open socket directly to that process's `stdin` and `stdout` (`StandardInput=socket`, `StandardOutput=socket`).
3. `outpost-ctl trigger` reads one tiny line of JSON (`{"action":"apply"}\n`), asks `systemd` to start `outpost-update.service` asynchronously (`--no-block`), writes `{"ok":true,"started":true}\n` back to `stdout` (which travels straight over the socket back to `outpost-coord`), and exits in ~15 milliseconds!

---

### 3.6 Loopback (`127.0.0.1`) & SSH Port Forwarding (Tunnels)

Outpost binds all three server HTTP endpoints exclusively to **`127.0.0.1`** (the **loopback interface** — a virtual network interface that only talks to the same machine):
- `127.0.0.1:4518` — Coordinator
- `127.0.0.1:4520` — Pi Worker
- `127.0.0.1:4519` — Root Host Executor

Nothing on your LAN or the public internet can connect directly to ports 4518, 4519, or 4520.

When `Outpost.app` connects to your server ([desktop/src-tauri/src/server_setup.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/server_setup.rs#L620-L650)), it spawns system OpenSSH (`/usr/bin/ssh`) with:
- **Pinned Ed25519 Host Key** (`-oStrictHostKeyChecking=yes`, `-oUserKnownHostsFile=<setup-id>.known_hosts`, `-oHostKeyAlias=outpost-setup-<id>`): Prevents Man-in-the-Middle (MITM) impersonation; if the server's SSH host key ever changes unexpectedly, Outpost refuses to connect.
- **Local Port Forwarding** (`-L 127.0.0.1:<random-local-port>:127.0.0.1:4518`): Any HTTP request sent by `Outpost.app` to `http://127.0.0.1:<random-local-port>` is transparently encrypted inside the SSH channel and delivered to `127.0.0.1:4518` on the Linux server.
- **Important property during updates:** Even when `outpost-native-coordinator.service` restarts for 2 seconds, the **SSH tunnel itself stays open and alive**. As soon as the new coordinator process binds `127.0.0.1:4518` again, traffic resumes automatically over the exact same tunnel!

---

## 4. Server Filesystem Layout (Code vs. Config vs. User Data)

One of the cleanest properties of the v2 architecture is the strict separation of **Code**, **Configuration**, and **User State**:

```text
/opt/outpost-native/                      # IMMUTABLE CODE & SHARED RUNTIMES (root:root, 0755)
├── current -> releases/host-b72d1e0e...  # Atomic symlink to active release
├── previous -> releases/host-7ed8ecd4... # Atomic symlink to previous release (for instant rollback)
├── releases/
│   ├── host-b72d1e0e9d6e1e6c43d2/        # Prebuilt compiled JS + prod node_modules (~160 MB unpacked)
│   │   ├── server/main.js                # Compiled coordinator entrypoint
│   │   ├── server/pi-worker/main.js      # Compiled worker entrypoint
│   │   ├── server/browser-engine/        # Python CDP browser daemon + uv.lock
│   │   ├── deploy/agent/host-executor.mjs
│   │   ├── deploy/environment/outpost-ctl.mjs
│   │   ├── node_modules/                 # Prebuilt prod-only JS dependencies
│   │   ├── node -> ../../runtimes/node   # Symlink to shared Node 24
│   │   ├── host-manifest.json            # Release ID, sequence, Pi version, extensions
│   │   └── release.json                  # Build metadata (commit, builtAt, prebuilt: true)
│   └── ... (max 3 releases retained; older ones auto-pruned)
└── runtimes/
    ├── node -> node-24.22.1/             # Shared pinned Node.js 24 binary (reused across updates)
    ├── node-24.22.1/
    ├── python/                           # Shared Python toolchain (when browser enabled)
    └── browser-venv/                     # Shared Python venv + .lock-sha256 (only re-synced if uv.lock changes)

/etc/outpost-native/                      # CONFIGURATION & TRUST ANCHORS (root:root)
├── installation.json                     # 0644 — environmentId, active release ID, fullControl flag
├── publisher.pub                         # 0644 — Base64 32-byte Ed25519 publisher public key
├── coordinator.env                       # 0600 — PORT=4518, static paths (NO versioned release hashes)
├── worker.env                            # 0600 — OUTPOST_PI_WORKER_PORT=4520, current/pi-release.json
├── host.env                              # 0600 — OUTPOST_HOST_PORT=4519 (if fullControl)
├── coordinator/
│   ├── worker-token                      # 0600 outpost-coord — shared auth token for worker & /internal/drain
│   └── host-token                        # 0600 outpost-coord — shared auth token for root host-executor
└── worker/
    └── worker-token                      # 0600 outpost-pi — matching worker auth token

/var/lib/outpost-native/                  # USER STATE & RUNTIME DATA (NEVER TOUCHED BY UPDATES!)
├── coordinator/
│   ├── ledger.sqlite                     # Tasks, chats, paired devices, artifacts, schedules
│   └── chrome-profiles/                  # Persistent Google Chrome logins & cookies
├── worker/
│   ├── profile/                          # Model provider credentials & Pi agent profile
│   └── sessions/                         # Active Pi agent sessions
├── workspaces/                           # Shared project workspaces (group: outpost-workspaces)
└── update/                               # 0755 outpost-coord — Updater handoff & status directory
    ├── incoming.tar.gz                   # Ephemeral uploaded release (deleted/moved by outpost-ctl)
    ├── incoming.json                     # Ephemeral signed manifest (deleted by outpost-ctl)
    ├── status.json                       # 0644 root — Authoritative state, error, journalctl logTail
    ├── update.log                        # Append-only timestamped server updater log
    └── lock                              # Non-blocking PID lockfile preventing concurrent updates

/run/outpost-updater/                     # RUNTIME IPC DIRECTORY (tmpfs in RAM, managed by systemd)
└── control.sock                          # 0660 root:outpost-coord — systemd-activated trigger socket

/usr/local/bin/outpost-ctl                # 0755 root — Standalone Node 24 updater CLI (self-updating)

/etc/systemd/system/                      # SYSTEMD UNITS (all static, never contain release hashes)
├── outpost-native-worker.service
├── outpost-native-coordinator.service
├── outpost-native-host.service           # Only when fullControl is enabled
├── outpost-updater.socket                # Listens on /run/outpost-updater/control.sock
├── outpost-updater@.service              # Runs `outpost-ctl trigger` per socket connection
├── outpost-update.service                # Runs `outpost-ctl apply --from-incoming`
└── outpost-rollback.service              # Runs `outpost-ctl rollback`
```

**Why sharing `runtimes/node` and `runtimes/browser-venv` matters:**
Node.js (~100 MB) and the Python browser venv (~250 MB) rarely change between app updates. Sharing them under `/opt/outpost-native/runtimes/` cuts update time from 60+ seconds down to **~5 seconds** and avoids redundant disk writes and internet downloads on every deploy.

---

## 5. Phase 1: Building & Signing a Prebuilt Release on Your Mac

Running `./desktop/build-mac.sh` ([desktop/build-mac.sh](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/build-mac.sh)) executes three scripts in order:
1. `node ../scripts/package-host-release.mjs`
2. `node ../scripts/sign-releases.mjs`
3. `npx tauri build --bundles app` (+ macOS `codesign`)

### Step 1A: Packaging (`scripts/package-host-release.mjs`)
Inside [scripts/package-host-release.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/package-host-release.mjs):

1. **Compile TypeScript → Plain ESM JavaScript (`tsc`)**:
   - Writes a temporary `.tsconfig.release.json` extending the repo's `tsconfig.json` with `noEmit: false`, `rootDir: server`, `outDir: <stage>/server`, `include: ["server/**/*.ts"]`, `exclude: ["server/**/*.test.ts"]`.
   - Compiles all server source code into clean `.js` files right alongside `server/browser-engine/*.py` (preserving relative `import.meta.url` paths like `../browser-engine/daemon.py`).
   - **Why:** Production Linux services run `node /opt/outpost-native/current/server/main.js` directly instead of `node --import tsx .../server/main.ts`. Faster startup (<1 second), lower RAM, and zero dev dependencies (`typescript`, `tsx`) needed on the server.

2. **Prepare cached production-only `node_modules`**:
   - Hashes `package.json` + `package-lock.json` to compute a cache key under `.outpost/release-deps-cache/<hash>/`.
   - If not cached yet, runs `npm ci --omit=dev --ignore-scripts` in a temporary directory and atomically moves it into the cache.
   - **Why this works from macOS → Linux x86_64:** All 146 production packages in `package-lock.json` are pure JavaScript (zero `.node` native C++ binaries; SQLite uses Node 24's built-in `node:sqlite`). Because there is no platform-specific machine code, `node_modules` built on macOS runs identically on Ubuntu x86_64.
   - **Why `--ignore-scripts`:** Prevents third-party npm packages from executing arbitrary `postinstall` shell scripts during packaging.

3. **Build-time Node ESM import smoke test**:
   - Right after copying `node_modules` into the staging folder, `package-host-release.mjs` spawns `node --input-type=module` inside the staging directory and dynamically imports every major compiled server entrypoint (`coordinator.js`, `http.js`, `updater.js`, `installation.js`, `initialize.js`, `pi-worker/http.js`, `pi-worker/runs.js`, `pi-worker/local.js`).
   - **Why:** If any server code accidentally imports a `devDependency` (like `playwright`) or has a broken relative import, the build **fails immediately on your Mac** before the tarball is even created!

4. **Deterministic Content-Addressed Release ID**:
   - Hashes every compiled `.js`, static runtime file, and browser-engine `.py` file in sorted order:
     `id = "host-" + sha256.slice(0, 20)` (e.g., `host-b72d1e0e9d6e1e6c43d2`).
   - Identical source code always produces the exact same Release ID; any 1-byte code change produces a brand-new Release ID.

5. **Pack `host-release.tar.gz` + `host-release.json`**:
   - Packs the staging directory with `/usr/bin/tar -czf` and `COPYFILE_DISABLE=1` (prevents macOS from injecting AppleDouble `._*` extended-attribute metadata files into the tarball).
   - Output is ~31.3 MiB, written to `desktop/src-tauri/resources/host-release.tar.gz` alongside `desktop/src-tauri/resources/host-release.json` (containing `id`, `commit`, `builtAt`, `sha256`, `size`, `runtimePinsSha256`, `manifest`, and pinned `nodeVersion` / `uvVersion` / `pythonVersion`).

### Step 1B: Cryptographic Signing (`scripts/sign-releases.mjs`)
Inside [scripts/sign-releases.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/sign-releases.mjs):

1. **Loads the Publisher Ed25519 Private Key**:
   - On macOS, reads the PKCS#8 DER private key from macOS Keychain (`security find-generic-password -s dev.outpost.release-signing -a publisher-v1 -w`) — or from `OUTPOST_RELEASE_SIGNING_KEY_FILE` (mode `0600`) in CI — and immediately zeros the temporary byte buffers in a `finally` block (`bytes.fill(0)`).
2. **Single-Pass Streaming Tarball Audit (`inspectArchive`)**:
   - Inspects the exact bytes of `host-release.tar.gz` in a single streaming gzip pass (`tarfile.open(..., mode='r|gz')`) and enforces strict invariants:
     - Archive size `0 < size <= 256 MiB`, member count `<= 100,000`, total uncompressed size `<= 512 MiB`.
     - Zero absolute paths, zero `..` path traversal, zero sparse files, zero duplicate normalized names, zero hardlinks.
     - Symlinks are ONLY allowed inside `node_modules/` (e.g., `node_modules/.bin/*`) and MUST stay strictly relative and contained inside `node_modules/`.
     - Every required entrypoint (`server/main.js`, `server/pi-worker/main.js`, `deploy/agent/host-executor.mjs`, `deploy/environment/outpost-ctl.mjs`, etc.) must be present.
3. **Signs the Canonical Authorization Payload**:
   - Builds a deterministic JSON byte string binding `{ schema: 1, id, manifest, sha256, size, runtimePinsSha256, requiredTools }`.
   - Signs those exact bytes with Ed25519 (`crypto.sign(null, payload, key)`), self-verifies the signature immediately with the derived public key, and writes `authorization: { payload, signature, publisherPublicKey }` into `desktop/src-tauri/resources/host-release.json`.

### Step 1C: Bundling Into `Outpost.app`
[desktop/src-tauri/tauri.conf.json](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/tauri.conf.json#L37) declares:
```json
"resources": {
  "resources/host-release.tar.gz": "host-release.tar.gz",
  "resources/host-release.json": "host-release.json"
}
```
Tauri embeds both files directly inside `Outpost.app/Contents/Resources/` and seals the entire `.app` bundle with macOS `codesign`. Every copy of `Outpost.app` carries its exact matching signed server release inside it — zero external release servers or CDNs required.

---

## 6. Phase 2: Delivering the Update (Mac → Server)

There are three ways a release reaches a server, and **all three converge on the exact same `/usr/local/bin/outpost-ctl` engine on the server**.

### 6.1 Path A: In-App Connected Push (Day-to-Day, Zero SSH/Sudo)

This is the normal path once a server is on v2.

#### On your Mac (`desktop/src-tauri/src/server_update.rs` & `transport.rs`)
1. When you click **Update server** (or when auto-update triggers), React invokes the Tauri command `server_update_apply(environmentId)` in [server_update.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/server_update.rs#L276-L300).
2. Rust reads `host-release.json` and `host-release.tar.gz` from `Outpost.app/Contents/Resources/` on a background blocking thread, re-verifying the file's exact byte size and SHA-256 against `host-release.json` before sending a single byte over the wire.
3. `transport::State::push_update` ([transport.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/transport.rs#L498-L563)) computes the device-signed authentication headers using your Mac's paired Ed25519 Device Identity Key:
   - `x-outpost-device-id`: Your Mac's paired UUID
   - `x-outpost-environment-id`: Target server's installation UUID
   - `x-outpost-issued-at`: Current epoch timestamp in ms
   - `x-outpost-sha256`: 64-hex SHA-256 of the tarball
   - `x-outpost-manifest`: Base64-encoded `host-release.json` (contains the Publisher Ed25519 signature!)
   - `x-outpost-signature`: Base64 Ed25519 signature over the canonical string:
     ```text
     update.apply\n<environmentId>\n<deviceId>\n<issuedAt>\n<sha256>\n<sha256(manifestBase64)>\n
     ```
4. Rust sends `POST <tunnel-endpoint>/v2/update/apply` with `content-type: application/octet-stream` and the raw binary tarball as the HTTP body (timeout: `300s`).
   - **Why raw binary + header auth instead of JSON?** Base64-encoding a 31 MiB tarball inside JSON would inflate it by +33% (~42 MiB) and force Node to buffer the entire string in RAM before `JSON.parse()`. Streaming raw binary lets the server authenticate headers **before reading a single byte of the body** and stream chunks straight to disk with constant ~64 KiB memory usage!

#### On your Server (`server/gateway/http.ts` & `server/environment/updater.ts`)
1. [http.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/gateway/http.ts#L79-L103) parses and validates all 6 headers (`zod`), checks `|now - issuedAt| < 300s`, verifies your Mac's Ed25519 device signature, checks `environmentId` matches this server, and consumes the request in `ReplayCache`.
2. [ServerUpdater.stageAndApply](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/environment/updater.ts#L128-L206) streams `req` into `/var/lib/outpost-native/update/incoming.<ts>.tar.gz.part`:
   - Enforces a hard `256 MiB` ceiling mid-stream (destroying the connection with HTTP `413` if exceeded).
   - Handles disk backpressure (`if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }`).
   - Computes SHA-256 incrementally on every chunk.
   - Verifies computed SHA-256 matches `x-outpost-sha256` (rejecting with HTTP `400` and deleting the `.part` file on any mismatch).
   - Atomically renames `.part` files into `incoming.tar.gz` and `incoming.json`.
3. Calls `triggerUpdaterSocket('/run/outpost-updater/control.sock', 'apply')` and immediately returns **HTTP `202 Accepted`** (`{ ok: true, started: true, releaseId }`) to your Mac!

---

### 6.2 Path B: One-Shot Migration for Pre-v2 Live Servers (In-App or CLI)

Older servers running pre-v2 releases do not yet have `POST /v2/update/apply`, `update.status`, `/usr/local/bin/outpost-ctl`, or `outpost-updater.socket`.

When `Outpost.app` queries `update.status` on an older server ([server_update.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/server_update.rs#L218-L246)), the old coordinator returns `unknown_query`. Rust catches that cleanly, falls back to `/v2/environment` to read the installed release, sets `updaterReady: false`, and checks whether `terminal::resolve(setup, registry, environment_id)` finds a saved host-key-pinned SSH binding for this server.

When you click **Migrate & update server** in `Outpost.app` (`server_update_migrate` in [server_update.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/server_update.rs#L302-L456)):
1. **Privilege probe**: Runs a 1-second check over your pinned SSH target to see whether the user is `root` (`id -u == 0`), has passwordless `sudo -n true`, or needs a sudo password.
2. **One-time password prompt (only if needed)**: Uses macOS's native hidden password dialog (`osascript`). The password is kept in a `zeroize::Zeroizing<Vec<u8>>` buffer, never saved to disk or logs, and wiped to all zeros immediately after being piped to SSH stdin.
3. **Single-stream SSH payload**: Sends `[optional sudo password\n]` + `[JSON header containing outpost-ctl.mjs, publisherPublicKey, host-release.json, size, sha256]\n` + `[raw 31 MiB host-release.tar.gz]` into:
   ```bash
   sudo -k -S -p '' -- /usr/bin/python3 -c 'import base64;exec(base64.b64decode("..."))' --from-stdin
   ```
   - **Clever Unix trick**: `sudo -S` reads *only the first line* (the password) from `stdin` and hands the remainder of the `stdin` stream untouched to `python3`!
4. **Inside [migrate_v2_updater.py](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/migrate_v2_updater.py)**:
   - Streams the tarball directly into `/var/lib/outpost-native/update/incoming.tar.gz` while verifying its SHA-256, and writes `incoming.json`.
   - Clears any stuck legacy `runtime_update` / `maintenance_checkpoint` holds in `ledger.sqlite` (leaving every task, chat, device, and credential row untouched!).
   - Copies/links pinned Node and any existing `browser-venv` into `/opt/outpost-native/runtimes/` (rewriting `pyvenv.cfg` and symlinks cleanly).
   - Writes `/usr/local/bin/outpost-ctl` (`0755`) and `/etc/outpost-native/publisher.pub` (`0644`).
   - Rewrites `.env` files and systemd units to use static `/opt/outpost-native/current` paths, and installs `outpost-updater.socket`, `outpost-updater@.service`, `outpost-update.service`, and `outpost-rollback.service`.
   - Deletes legacy updater clutter (`/etc/sudoers.d/outpost-update`, `/usr/local/libexec/outpost-update`, `/usr/local/lib/outpost-updater`, `/etc/outpost-native/auto-update*.json`).
   - Runs `systemctl daemon-reload`, `systemctl enable --now outpost-updater.socket`, and `systemctl start outpost-update.service` to apply the new v2 release immediately!
   - Outputs structured JSON (including `status.json` and `logTail` if anything failed) so the Mac app displays exact progress or errors.

*(For servers connected by raw URL without a saved SSH setup, the equivalent CLI wrapper is `npm run migrate:updater -- user@host`, implemented in [scripts/migrate-server-updater.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/migrate-server-updater.mjs).)*

---

### 6.3 Path C: Direct SSH CLI Push for Development

For quick terminal deploys without rebuilding `Outpost.app`, run:
```bash
npm run deploy:server -- user@host
```
[scripts/deploy-server.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/deploy-server.mjs) runs `buildHostRelease()`, signs it with your macOS Keychain publisher key, uploads the tarball + manifest to `/tmp` via `scp`, runs `sudo /usr/local/bin/outpost-ctl apply /tmp/... --manifest /tmp/...`, and deletes the `/tmp` files.

---

## 7. Phase 3: Crossing the Privilege Boundary (Unprivileged Coordinator → Root Updater)

This is the architectural centerpiece that replaced `sudoers` and 2,900 lines of Rust SSH orchestration:

1. `outpost-coord` (running inside `NoNewPrivileges=yes` + `ProtectSystem=strict`) opens a local connection to `/run/outpost-updater/control.sock` and writes literally 19 bytes:
   ```json
   {"action":"apply"}
   ```
   (or `{"action":"rollback"}`).
2. The Linux kernel verifies that the connecting process belongs to group `outpost-coord` (matching `0660 root:outpost-coord`). Any other unprivileged user (including `outpost-pi` running AI agent tools!) gets `EACCES` (Permission Denied).
3. `systemd` (`outpost-updater.socket`, `Accept=yes`) spawns `outpost-updater@<id>.service` running `/usr/local/bin/outpost-ctl trigger` as `root`.
4. `handleTrigger()` in [outpost-ctl.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/outpost-ctl.mjs#L1103-L1126):
   - Parses the JSON strictly. **Only** `"apply"` or `"rollback"` is accepted. No paths, flags, shell arguments, or URLs can be passed across the socket!
   - Checks whether `/var/lib/outpost-native/update/lock` is currently held by a live PID — if so, replies `{"ok":false,"error":"update_in_progress"}` immediately.
   - Runs `/usr/bin/systemctl start --no-block outpost-update.service` (or `outpost-rollback.service`).
   - Replies `{"ok":true,"started":true}\n` and exits.

**Why `--no-block` + a separate `outpost-update.service` unit is essential:**
- `outpost-update.service` runs in its own independent `systemd` **cgroup** (control group).
- Moments later, `outpost-ctl apply` will run `systemctl restart outpost-native-coordinator.service` — killing and restarting the coordinator process that triggered the update!
- Because `outpost-update.service` is completely decoupled from both the coordinator and the short-lived trigger handler, restarting the coordinator **cannot** interrupt or SIGHUP the updater mid-swap.

---

## 8. Phase 4: Inside `outpost-ctl` — The 12-Step Atomic Transaction

Every step below lives in [deploy/environment/outpost-ctl.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/outpost-ctl.mjs#L791-L1043).

### Step 1: Root Check & Non-Blocking Lockfile (`acquireLock`)
- Confirms `process.getuid() === 0`.
- Atomically creates `/var/lib/outpost-native/update/lock` using `openSync(lockPath, 'wx', 0o644)` (`O_CREAT | O_EXCL` — guaranteed by the kernel to succeed for at most one process).
- Writes its own PID + timestamp.
- **Crash recovery**: If the lockfile already exists, reads the recorded PID and probes `process.kill(pid, 0)` (which checks process existence without sending a signal). If that PID no longer exists (e.g., server lost power mid-update), it removes the stale lock and acquires a fresh one automatically.

### Step 2: Quarantine Into a Root-Only Directory (TOCTOU Defense)
- **What is TOCTOU?** *Time-of-Check to Time-of-Use*: if `outpost-ctl` verified a tarball sitting inside `outpost-coord`'s writable folder `/var/lib/outpost-native/update/incoming.tar.gz` and then extracted it a millisecond later, a compromised `outpost-coord` could race to swap the file in between verification and extraction!
- **Defense**: Before verifying anything, `outpost-ctl` moves `incoming.tar.gz` into a freshly created `0700` (`root`-only) folder `/opt/outpost-native/releases/.staging-in-<uuid>/release.tar.gz` (using `renameSync`, with a `copyFileSync + rmSync` fallback if `/var` and `/opt` are mounted on separate disk partitions — preventing `EXDEV` errors). `outpost-coord` has zero visibility or access inside that folder.

### Step 3: Cryptographic Signature & Integrity Verification (`verifySignedRelease`)
- Reads the root-owned Ed25519 public key from `/etc/outpost-native/publisher.pub` and wraps the raw 32-byte key with the standard ASN.1 SPKI DER header (`302a300506032b6570032100`) for `crypto.createPublicKey()`.
- Verifies:
  1. `authorization.publisherPublicKey === expectedPublisherKey`
  2. `crypto.verify(null, payloadBytes, publicKey, signatureBytes) === true`
  3. `payload.id` matches `^host-[a-f0-9]{20}$`
  4. Actual file size of `release.tar.gz` equals `payload.size` (and `<= 256 MiB`)
  5. Actual SHA-256 of `release.tar.gz` equals `payload.sha256`
- Note: `--allow-unsigned` is **hard-blocked** whenever `--from-incoming` is used (`outpost-update.service` always requires valid publisher signatures).

### Step 4: Tarball Path Safety Audit & Extraction
- Runs `tar -tzf` to inspect every archive member *before extracting*: rejects empty archives, `> 100,000` entries, any absolute path (`/etc/...`), or any `..` parent traversal segment.
- Extracts into `/opt/outpost-native/releases/.staging-<releaseId>-<uuid>/` with `--no-same-owner --no-same-permissions`, then sets `0755` (`root:root`).
- Verifies that `host-manifest.json` inside the extracted tree matches the signed `targetReleaseId` and that `server/main.js`, `server/pi-worker/main.js`, and `deploy/agent/host-executor.mjs` exist.

### Step 5: Shared Runtime Linking (`ensureSharedNode` & `syncBrowserVenvIfNeeded`)
- **Node.js**: Reads `deploy/environment/runtime-pins.json` (`nodeVersion`, `nodeSha256`). If `/opt/outpost-native/runtimes/node-<version>/bin/node` already exists (the 99% case!), it skips downloading completely and simply creates a symlink `<staging>/node -> /opt/outpost-native/runtimes/node`. If a future release bumps the Node version, it downloads the official tarball, verifies its exact SHA-256, extracts atomically, and updates `/opt/outpost-native/runtimes/node`.
- **Browser Python venv**: Computes SHA-256 of `<staging>/server/browser-engine/uv.lock` and compares it against `/opt/outpost-native/runtimes/browser-venv/.lock-sha256`.
  - If equal (the 99% case!): **0 seconds spent, zero network calls!**
  - If `uv.lock` changed: runs `uv sync --frozen` in the shared venv and records the new `.lock-sha256`.

### Step 6: In-Memory Soft Drain (`POST /internal/drain`)
- Reads `/etc/outpost-native/coordinator/worker-token` and sends `POST http://127.0.0.1:<coordPort>/internal/drain`.
- Inside [server/environment/maintenance.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/environment/maintenance.ts), `startSoftDrain()` sets a **purely in-memory boolean** `softDraining = true` (rejecting brand-new task dispatches while finishing any active ones) and returns `{ idle, activeRuns }`.
- `outpost-ctl` polls up to 30 seconds for `activeRuns === 0`.
- **Why purely in memory?** Because the coordinator process is about to be restarted! When the new process boots (or if the machine crashes/reboots), RAM starts fresh with `softDraining = false` — making sticky "stuck in maintenance mode" bugs mathematically impossible.

### Step 7: Atomic Promotion, Unit Sync & Symlink Swap
- Moves the staged directory into `/opt/outpost-native/releases/<targetReleaseId>` (if reinstalling the same release ID, temporarily moves the existing directory aside to `.replaced-...` so rollback can still restore it!).
- Updates `/opt/outpost-native/previous` symlink to point to the old release.
- Calls `ensureUnitsMatchRelease(releaseDir, installation)`:
  - Checks whether `releaseDir` is compiled v2 (`server/main.js` exists) or legacy pre-v2 (`.ts` + `tsx`).
  - Syncs `OUTPOST_RUNTIME_RELEASE` in `coordinator.env`: strips it for v2 (which auto-detects from `host-manifest.json`), or sets it to the release ID if ever rolling back to a legacy pre-v2 `.ts` release.
  - Rewrites systemd service units ONLY if their contents actually changed, and runs `systemctl daemon-reload` only when needed.
- **Atomically swaps `/opt/outpost-native/current` → `/opt/outpost-native/releases/<targetReleaseId>`** via `atomicSymlink()`.

### Step 8: Service Restart
- Runs:
  ```bash
  /usr/bin/systemctl restart outpost-native-worker.service outpost-native-coordinator.service [outpost-native-host.service]
  ```
- Because all three services resolve their entrypoints through `/opt/outpost-native/current`, every restarted service immediately boots the new release.

### Step 9: Multi-Service Health & Stability Verification (`verifyHealth`)
For up to 60 seconds, `outpost-ctl` verifies **every single running layer** every second:
1. **Coordinator check**: `GET http://127.0.0.1:4518/v2/environment` must return HTTP `200` AND `json.runtime.release === targetReleaseId`.
2. **Pi Worker check**: `POST http://127.0.0.1:4520/v1` (with `Bearer <worker-token>` and `{ type: "management", request: { type: "runtime.inventory" } }`) must return HTTP `200` AND `json.releaseId === targetReleaseId`.
3. **Host Executor check** *(if `outpost-native-host.service` is active)*: `GET http://127.0.0.1:4519/health` must return HTTP `200` AND `json.ready === true`.
4. **Crash-loop stability window**: Runs `systemctl show --property=ActiveState,SubState,MainPID,NRestarts` on all units and requires every service to stay `active/running` with the **exact same `MainPID` and `NRestarts`** continuously across the stability window (default 4 seconds). If a service crashes 2 seconds after booting and systemd restarts it with a new PID, the stability timer resets and ultimately fails verification!

### Step 10: Commit, Self-Update & Release Pruning
Only after **every** health and stability check passes:
1. Atomically updates `release` in `/etc/outpost-native/installation.json`.
2. **Self-updates `/usr/local/bin/outpost-ctl`** from `<newRelease>/deploy/environment/outpost-ctl.mjs` (if the bytes differ) — so updater improvements roll out seamlessly alongside normal server updates!
3. Removes any `.replaced-*` backup and prunes `/opt/outpost-native/releases/`, keeping the **3 most recent releases** (always preserving `current` and `previous`) plus removing any stale `.staging-*` temp folders.
4. Writes `/var/lib/outpost-native/update/status.json` with `state: "succeeded"`, `currentRelease`, `previousRelease`, `finishedAt`, `error: null`, `logTail: null`.

### Step 11: Automatic Self-Healing Rollback (On Any Failure)
If an error occurs **before** the symlink swap (e.g., bad signature, corrupt tarball, disk error):
- Cleans up staging temp files. Your running server was never restarted and stays completely untouched (`state: "failed"`).

If an error occurs **after** the symlink swap (e.g., a service crashed on boot or failed health verification):
1. Immediately captures the last 60 lines of `journalctl -u outpost-native-worker.service -u outpost-native-coordinator.service [-u outpost-native-host.service] --no-pager -n 60 --output=short-iso` (`logTail`).
2. Writes `state: "running", stage: "Health check failed; rolling back to previous release"`.
3. Re-syncs units and `coordinator.env` for the old release (`ensureUnitsMatchRelease(oldTarget, installation)`).
4. Atomically flips `/opt/outpost-native/current` back to `oldTarget`.
5. Restarts all services and runs `verifyHealth(oldRelease, units)` to confirm the server recovered cleanly.
6. Deletes the broken release directory so it doesn't waste disk space.
7. Writes `status.json` with `state: "rolled_back"`, `currentRelease: oldRelease`, the original `error` message, and the captured `logTail`.

### Step 12: Manual 1-Click Rollback (`outpost-ctl rollback`)
Clicking **Roll back** in `Outpost.app` sends a signed `POST /v2/update/rollback` → Coordinator triggers `{"action":"rollback"}` on `/run/outpost-updater/control.sock` → `systemd` starts `outpost-rollback.service` → `outpost-ctl rollback` soft-drains, flips `current` ↔ `previous`, restarts services, verifies health, and updates `status.json`.

---

## 9. Phase 5: Desktop App State, Restart-Resilient Polling & Auto-Update

The desktop frontend ([desktop/src/automatic-updates.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/automatic-updates.ts), [AutomaticUpdates.tsx](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/AutomaticUpdates.tsx), and [RuntimeSettings.tsx](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/RuntimeSettings.tsx)) is intentionally **stateless and server-first**:

- **Single source of truth**: The app never stores an update journal on your Mac. Every time a server connects or you open **Settings → Server update**, it calls `server_update_status` → `update.status` query → reads the server's `status.json` and compares `server.currentRelease` against the bundled `host-release.json`'s `id`.
- **Restart-resilient polling**: After clicking **Update server** or **Roll back**, the controller polls `server_update_status` every `2000 ms`. During the ~2–4 second window while `systemd` restarts the coordinator, HTTP requests transiently fail with connection-reset errors. Because `expectRestart || prev.restarting || prev.server.state === 'running'` is true, the controller keeps showing **"Restarting server services…"** (never alarming the user with a fake "Server offline" error) until the new coordinator answers.
- **Safe "Auto-update when connected"**:
  - Stored per-server in `localStorage` (`outpost.serverAutoUpdate.v2`).
  - Only triggers when **all** of these hold: `autoUpdate[envId] === true`, `updateAvailable === true`, `server.updaterReady === true`, `server.state` is not `failed` or `rolled_back`, and this bundled release ID has not already been attempted in this session (`autoAttempted.get(envId) !== bundled.id`).
  - **Why `autoAttempted` matters:** If a bad build ever rolled back automatically, the Mac will **never** enter an infinite push → crash → rollback → push loop!
- **Actionable diagnostics**: Whenever `state` is `rolled_back` or `failed`, `RuntimeSettings.tsx` displays the exact `serverStatus.error` and an expandable **Server logs (journalctl)** drawer containing `serverStatus.logTail`.

---

## 10. Security Model & Threat Matrix

| Threat / Failure Scenario | How v2 Prevents or Contains It |
| --- | --- |
| **Compromised `outpost-coord` attempts to escalate to `root`** | `NoNewPrivileges=yes` + `ProtectSystem=strict` block `sudo`/writes to `/etc` and `/opt`. The updater socket only accepts `{"action":"apply"}` or `{"action":"rollback"}`. `outpost-ctl` requires a valid Ed25519 signature matching root-owned `/etc/outpost-native/publisher.pub`. |
| **Compromised `outpost-pi` (AI agent tool execution) tries to trigger updates** | `/run/outpost-updater/control.sock` is `0660 root:outpost-coord`. `outpost-pi` is neither `root` nor in group `outpost-coord`, so the kernel denies socket access (`EACCES`). |
| **TOCTOU race: modifying `incoming.tar.gz` between check and extract** | `outpost-ctl` moves `incoming.tar.gz` into a `0700` root-only directory *before* checking SHA-256, verifying the Ed25519 signature, or running `tar`. |
| **Corrupted upload or truncated stream over bad Wi-Fi** | Streaming SHA-256 check on the coordinator *plus* full SHA-256 + Ed25519 re-verification inside `outpost-ctl` before touching anything. |
| **Tar-slip / zip-bomb / malicious symlink inside archive** | Both `sign-releases.mjs` (on Mac) and `outpost-ctl` (on server) reject `..`, absolute paths, hardlinks, `> 100,000` entries, `> 256 MiB` compressed, `> 512 MiB` uncompressed, and any symlink outside `node_modules/`. |
| **Replayed HTTP update/rollback request** | Signed `issuedAt` (±5 min window) + in-memory `ReplayCache` (returns HTTP `409 replayed_request`). |
| **Malicious `postinstall` script in an npm package** | Packaging runs `npm ci --omit=dev --ignore-scripts`; the server never runs `npm` at all. |
| **Power loss or crash mid-update** | Temp-file + atomic `rename(2)` for symlinks, configs, and `status.json`; stale-PID lock recovery; soft drain is in-memory only (no sticky SQLite holds). |
| **Broken release crashes on startup** | Multi-service health check (`:4518`, `:4520`, `:4519`) + stable PID window automatically triggers rollback to `previous` and captures `journalctl` logs. |
| **SSH MITM during initial setup or migration** | Strict host-key pinning (`StrictHostKeyChecking=yes`, dedicated per-server `known_hosts`, `HostKeyAlgorithms=ssh-ed25519`). |

---

## 11. Real-World Failure Modes Caught During Live Rollout

Every production engineering system gets sharper when it meets a real server. During the very first live migration on `Outpost 1`, our new safety net caught **three subtle bugs** (and kept the server alive through all of them!):

1. **Hidden `devDependency` import (`playwright`) in production code**:
   - `server/documents/documents.ts` had a top-level `import { chromium } from 'playwright'` even though `coordinator.ts` only used `renderHTML` (and `playwright` was in `devDependencies`).
   - **What happened**: The new coordinator crashed on startup → `outpost-ctl` caught `ECONNREFUSED 127.0.0.1:4518` and automatically rolled back to the previous release.
   - **Permanent fix**: Lazy-imported `playwright` inside `renderPDF()` AND added a **build-time Node ESM import smoke test** to `scripts/package-host-release.mjs` so missing runtime packages fail on Mac before packaging.

2. **Symlink vs. `realpath` entrypoint guard in `host-executor.mjs`**:
   - `deploy/agent/host-executor.mjs` had `if (import.meta.url === pathToFileURL(process.argv[1]).href)`.
   - **What happened**: Because v2 systemd units launch `/opt/outpost-native/current/deploy/agent/host-executor.mjs` (a symlink), Node resolved `import.meta.url` to `/opt/outpost-native/releases/<id>/...` while `process.argv[1]` remained `/opt/outpost-native/current/...`. The check returned `false`, so `host-executor.mjs` exited with code `0` without binding `:4519` — caught immediately by `outpost-ctl`'s port `4519` health check and surfaced in the UI's `journalctl` drawer!
   - **Permanent fix**: Switched entrypoint guards in `host-executor.mjs`, `initialize.ts`, and `outpost-ctl.mjs` to compare `realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))`.

3. **Rolling back from v2 to a legacy pre-v2 `.ts` release**:
   - Compiled v2 releases auto-detect their Release ID from `host-manifest.json`, whereas older pre-v2 `.ts` releases relied on `OUTPOST_RUNTIME_RELEASE` in `coordinator.env`.
   - **Permanent fix**: `syncCoordinatorReleaseEnv()` in `outpost-ctl.mjs` strips `OUTPOST_RUNTIME_RELEASE` when activating a v2 release and restores `OUTPOST_RUNTIME_RELEASE="<releaseId>"` if ever rolling back to a legacy pre-v2 `.ts` release.

---

## 12. Operations & Troubleshooting Reference

### Commands on your Mac
| Task | Command |
| --- | --- |
| Package, sign & build `Outpost.app` | `./desktop/build-mac.sh` |
| Package prebuilt server tarball only | `npm run package:server` |
| Sign packaged release with Keychain key | `node scripts/sign-releases.mjs` |
| Initialize publisher key in macOS Keychain (once) | `node scripts/sign-releases.mjs --init` |
| Push dev release directly over SSH | `npm run deploy:server -- user@host` |
| Migrate a pre-v2 server over SSH (CLI fallback) | `npm run migrate:updater -- user@host` |

### Commands on your Linux server
| Task | Command |
| --- | --- |
| Check updater status, active & retained releases | `sudo outpost-ctl status` |
| Check exact active release directory | `readlink -f /opt/outpost-native/current` |
| Check all Outpost services & updater socket | `systemctl status outpost-updater.socket outpost-native-coordinator outpost-native-worker outpost-native-host` |
| Watch live updater logs | `journalctl -u outpost-update.service -u outpost-rollback.service -n 100 --no-pager` |
| View persistent updater log file | `cat /var/lib/outpost-native/update/update.log` |
| Emergency manual rollback to previous release | `sudo outpost-ctl rollback` |
| Apply a local signed release manually | `sudo outpost-ctl apply /tmp/host-release.tar.gz --manifest /tmp/host-release.json` |

### Key Source Files Map
- **Packaging & Signing**: [scripts/package-host-release.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/package-host-release.mjs), [scripts/sign-releases.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/sign-releases.mjs), [desktop/build-mac.sh](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/build-mac.sh)
- **Server Updater Engine**: [deploy/environment/outpost-ctl.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/outpost-ctl.mjs), [deploy/environment/outpost-ctl.test.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/outpost-ctl.test.mjs)
- **Fresh Installer & Live Migration**: [deploy/environment/host_install.py](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/host_install.py), [deploy/environment/migrate_v2_updater.py](file:///Users/sudarshanrajagopalan/Developer/Outpost/deploy/environment/migrate_v2_updater.py), [scripts/migrate-server-updater.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/migrate-server-updater.mjs), [scripts/deploy-server.mjs](file:///Users/sudarshanrajagopalan/Developer/Outpost/scripts/deploy-server.mjs)
- **Server HTTP Intake & Soft Drain**: [server/environment/updater.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/environment/updater.ts), [server/gateway/http.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/gateway/http.ts), [server/environment/maintenance.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/server/environment/maintenance.ts)
- **Desktop Rust Client & React UI**: [desktop/src-tauri/src/server_update.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/server_update.rs), [desktop/src-tauri/src/transport.rs](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src-tauri/src/transport.rs), [desktop/src/automatic-updates.ts](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/automatic-updates.ts), [desktop/src/AutomaticUpdates.tsx](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/AutomaticUpdates.tsx), [desktop/src/RuntimeSettings.tsx](file:///Users/sudarshanrajagopalan/Developer/Outpost/desktop/src/RuntimeSettings.tsx)
