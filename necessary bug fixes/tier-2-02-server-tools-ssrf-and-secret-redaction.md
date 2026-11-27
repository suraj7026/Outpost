# Tier 2 — Spec 02: Harden Server Tools, Workspace I/O, Provider SSRF & Subagent Secret Redaction (S-20, S-21)

- **Tier / Priority:** Tier 2 — P1 (High Security Hardening)
- **Category:** Security (Filesystem TOCTOU, Arbitrary Code Execution, FFmpeg LFI, SSRF & Secret Leakage)
- **Findings Covered:** S-20, S-21
- **Affected Files:**
  - `server/artifacts/files.ts` (lines 10–45)
  - `server/capabilities/catalogue.ts` (lines 7, 17–29)
  - `server/media/media.ts` (lines 8–23)
  - `server/pi-management/contracts.ts` (lines 44–51)
  - `server/models/catalogue-types.ts` (lines 6–10), `server/models/catalogue.ts` (lines 221–225), `server/models/inference.ts` (line 4), `server/models/thinking.ts` (lines 10–12)
  - `server/pi-worker/runs.ts` (line 156) vs `server/pi-adapter/runtime.ts` (line 89)

---

## 1. S-20: `Workspace` Symlink/Hardlink/FIFO Races, `Capabilities.probe()` Execution & FFmpeg LFI

### 1.1 `server/artifacts/files.ts:10-45` (`Workspace` Path & File Hardening)

**How the current code works:**
```ts
for (const part of rel.split('/')) {
  cursor = join(cursor, part);
  if (existsSync(cursor)) requireThat(!lstatSync(cursor).isSymbolicLink(), 'symlink_forbidden');
}
...
const path = this.path(name), info = statSync(path);
requireThat(info.size <= 1_048_576, 'file_too_large');
return readFileSync(path, 'utf8');
```
And in `write()` (`lines 27-31`) and the Auto classifier (`lines 37-42`):
```ts
const path = this.path(name);
requireThat((existsSync(path) ? sha(readFileSync(path)) : null) === expectedHash, 'file_changed');
...
const previous = existsSync(path) ? readFileSync(path) : null;
```

**Why this is a security & stability risk:**
1. **TOCTOU symlink race:** `this.path(name)` calls `lstatSync` on each segment, then returns a string path that `statSync` / `readFileSync` / `renameSync` open later. A concurrent workspace process (`command.run` / Pi worker) can swap a directory or file for a symlink between `lstatSync` and `readFileSync`, escaping `this.root` to read or overwrite host files.
2. **Hardlink bypass of `securityPath()`:** `Workspace` never checks `info.nlink === 1`. If a command creates a hardlink `benign.txt` pointing to `.env` or `.git/hooks/pre-commit`, `file.read`/`file.write` treats `benign.txt` as `'routine'` instead of `'security'`, bypassing Auto-mode approval!
3. **Unbounded `readFileSync` & FIFO hang in `write()` / classifier:** `write()` (`line 28`) calls `readFileSync(path)` with **no size check and no `isFile()` check**! If `path` is a 500 MB file (OOM) or a named pipe / FIFO created in the workspace (`mkfifo p`), `readFileSync(path)` blocks the Node.js event loop **indefinitely**, freezing the entire coordinator.
4. **Orphaned `.tmp` files & `umask`:** If `renameSync` fails, `${path}.${id()}.tmp` is never unlinked; `mkdirSync`/`writeFileSync` modes (`0o2770`/`0o660`) are masked by process `umask` (usually `0o022`), stripping group-write bits (`0o640`) and breaking `outpost-pi` shared workspace access.

**What needs to be tightened:**
- Open files safely with `constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK`, then call `fstatSync(fd)`:
  - Verify `stat.isFile()` (rejecting FIFOs, sockets, devices, directories).
  - Verify `stat.nlink === 1` (rejecting hardlinks with `'hardlink_forbidden'`).
  - Verify `stat.size <= 1_048_576` **on the open fd** before reading via `readFileSync(fd)`.
  - Re-verify `realpathSync(dirname(path))` stays within `this.root` (and on Linux/macOS validate open fd path or walk parent directories with `O_DIRECTORY | O_NOFOLLOW` where feasible).
- Wrap temp-file creation in `try/catch` to `unlinkSync(temp)` on error, and explicitly `chmodSync(temp, this.sharedGroup ? 0o660 : 0o600)` (and `chmodSync` new dirs) to counteract `umask`.

### 1.2 `server/capabilities/catalogue.ts:7, 17-29` (Pre-Approval Binary Execution & TOCTOU)

**How the current code works:**
- `probe()` executes the registered executable (`--version` or configured probe args) with `cwd: '/tmp'` **before human approval** and hashes the binary separately from execution.

**Why this is a security risk:**
- Probing executes an untrusted binary before the user ever approves the capability; any binary dropped in a writable path runs arbitrary code during discovery/probe, and a swap between hash check and `execFile` bypasses hash pinning. Running with `cwd: '/tmp'` exposes predictable temp-dir behavior.

**What needs to be tightened:**
- Only allow probing binaries inside the strict root-owned `OUTPOST_EXECUTABLES` allowlist (rejecting any binary whose parent directories or binary itself are writable by non-root users).
- Verify binary ownership (`uid === 0`, `!(mode & 0o022)`), open an fd (`O_RDONLY | O_NOFOLLOW`), hash the fd, and execute from `/proc/self/fd/<fd>` on Linux (eliminating hash/exec TOCTOU) with an empty read-only `cwd` (`/` or private empty dir, never `/tmp`) and scrubbed `env`.

### 1.3 `server/media/media.ts:8-23` (FFmpeg HLS/Concat Local File Inclusion)

**How the current code works:**
- `audioClip()` passes user/workspace-controlled media input to `ffmpeg` with `-protocol_whitelist file,pipe`, without checking `stat.isFile()` or maximum file size first.

**Why this is a security risk:**
- With `-protocol_whitelist file,pipe`, FFmpeg's `hls`, `concat`, and `dash` demuxers parse a tiny `.m3u8` or `.txt` playlist file inside the workspace that references arbitrary `file:///etc/passwd` or `file:///var/lib/outpost-native/coordinator/...` paths and **transcodes/exfiltrates arbitrary local files** readable by `outpost-coord`!

**What needs to be tightened:**
- Explicitly restrict FFmpeg input demuxers (or pass `-protocol_whitelist pipe` only and stream the verified workspace file into FFmpeg via `stdin` pipe after opening with `O_NOFOLLOW`, `isFile()`, `nlink === 1`, and `size <= MAX_MEDIA_BYTES`). Streaming over `pipe:` makes `file://` playlist LFI structurally impossible!

---

## 2. S-21: Provider Base-URL SSRF (IPv4-Mapped IMDS, Cloud Metadata, Self-Hosted Catalogue) & Missing Subagent Secret Redaction

### 2.1 `server/pi-management/contracts.ts:44-51` (`CompatibleProvider` IPv6/IMDS SSRF Bypass)

**How the current code works:**
```ts
const url = new URL(value.baseUrl);
const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
  || /^169\.254\./.test(url.hostname) || /^\[fe[89ab]/i.test(url.hostname)
  || (url.protocol === 'http:' && !loopback && !value.allowInsecureHttp)) {
  context.addIssue({ ... });
}
```

**Empirically verified bypass:**
Running `CompatibleProvider.safeParse({ baseUrl: 'http://[::ffff:169.254.169.254]', allowInsecureHttp: true, ... })` returned **`success: true`**! Why? Node's WHATWG `URL` parser normalizes `http://[::ffff:169.254.169.254]` to hostname **`[::ffff:a9fe:a9fe]`**, which completely evades `/^169\.254\./` and `/^\[fe[89ab]/i`.

Additional trivial bypasses:
- AWS IPv6 IMDS: `http://[fd00:ec2::254]/latest/meta-data/`
- Alibaba Cloud metadata: `http://100.100.100.200/`
- DNS rebinding / custom domain pointing to `169.254.169.254` or `127.0.0.1:4519` (the root `host-executor`!)
- Unspecified addresses (`0.0.0.0`, `[::]`), multicast, and broadcast ranges.

### 2.2 `server/models/catalogue-types.ts:6-10`, `catalogue.ts:221-225`, `inference.ts:4`, `thinking.ts:10-12`

**How the current code works:**
- `local-self-hosted` providers in `catalogue-types.ts` / `catalogue.ts:221-225` and `inference.ts:4` use plain `z.url()` with **zero IP/metadata filtering** and forward configured `Authorization: Bearer <token>` headers to the target URL.
- `thinking.ts:10-12` calls `await response.json()` with **no response body size cap** (OOM risk from hostile/misconfigured endpoints) and interpolates raw response text into error messages (leaking internal endpoints/headers).

### 2.3 `server/pi-worker/runs.ts:156` (Missing Secret Redaction in Worker Subagents)

**How the current code works:**
- Compare `server/pi-adapter/runtime.ts:89` (which passes `secrets: [...]` into `new SubagentRuns(...)`) against `server/pi-worker/runs.ts:156`, which constructs `new SubagentRuns(...)` **without passing the `secrets` list**!
- As a result, when running in split coordinator/worker mode (the production v2 architecture!), subagent outputs, tool arguments, and logs emitted by `outpost-pi` skip secret redaction — risking leakage of API keys, OAuth tokens, and provider credentials into the ledger and desktop UI.

### What Needs to Be Tightened

1. **Create a shared, RFC-compliant IP/URL SSRF validator (`server/core/net-policy.ts`)** reused by `CompatibleProvider`, `catalogue-types.ts`, `inference.ts`, and `web-url.ts`:
   - Parse IPv4 and IPv6 literals via Node's `net.isIP()` (and decode IPv4-mapped IPv6 `::ffff:0:0/96`, IPv4-compatible `::/96`, NAT64 `64:ff9b::/96`, and `::ffff:xxxx:xxxx` hex forms into their underlying IPv4 bytes before checking!).
   - Unconditionally block at both validation time **and** DNS-resolution / socket-connect time (custom `lookup` / `undici` dispatcher pinning the validated IP to stop DNS rebinding):
     - Link-local & cloud metadata: `169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254/128`, `100.100.100.200/32`, `metadata.google.internal`, `metadata`
     - Unspecified / reserved: `0.0.0.0/8`, `::/128`, multicast (`224.0.0.0/4`, `ff00::/8`)
     - Outpost's own internal control ports (`127.0.0.1:4518`, `:4519`, `:4520`) — never allow an LLM provider `baseUrl` to point at `host-executor` or `coordinator`!
2. **Bound response reading & redact errors in `thinking.ts`:**
   - Stream response bodies up to a strict cap (`4 MiB` for metadata/thinking responses) and strip headers/raw upstream bodies from client-facing error strings.
3. **Pass active secret values into `SubagentRuns` in `server/pi-worker/runs.ts:156`:**
   - Mirror `server/pi-adapter/runtime.ts:89` by collecting configured provider API keys, OAuth access/refresh tokens, and worker tokens (excluding empty/short strings `< 8` chars) and passing them into `SubagentRuns` so worker-mode subagent transcripts are redacted identically to local mode.

---

## 3. Verification & Acceptance Criteria

- [ ] **Workspace:** Tests prove `Workspace.read()` and `Workspace.write()` reject symlinks, hardlinks (`nlink > 1`), FIFOs (`mkfifo`, completing immediately without hanging), and oversized files (`> 1 MiB`) before reading into RAM, and clean up `.tmp` files on error.
- [ ] **Capabilities & Media:** `Capabilities.probe()` rejects binaries outside the root-owned allowlist; `MediaTools.audioClip()` rejects a crafted `.m3u8` / `concat` playlist attempting `file:///etc/passwd` LFI.
- [ ] **SSRF:** Unit tests verify `CompatibleProvider`, `catalogue-types`, and `inference` reject:
  - `http://[::ffff:169.254.169.254]`
  - `http://[::ffff:a9fe:a9fe]`
  - `http://[fd00:ec2::254]`
  - `http://100.100.100.200`
  - `http://0.0.0.0:4519` and `http://127.0.0.1:4519` (Outpost internal host-executor)
  - A mock DNS resolver returning `169.254.169.254` for a public hostname.
- [ ] **Worker Redaction:** Unit test for `server/pi-worker/runs.ts` verifies that a subagent emitting a configured provider secret has that secret replaced with `[REDACTED]` before reaching the ledger.
