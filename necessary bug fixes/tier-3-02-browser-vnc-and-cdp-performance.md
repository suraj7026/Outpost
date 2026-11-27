# Tier 3 — Spec 02: Optimize Browser VNC Proxy, CDP Settling, Screenshots & Profile Cloning (F-03)

- **Tier / Priority:** Tier 3 — P2 (High Performance & Scalability)
- **Category:** Performance & Memory Safety (Streaming Backpressure, Latency & Event-Loop Hygiene)
- **Findings Covered:** F-03
- **Affected Files:**
  - `server/browser/vnc-proxy.ts` (lines 38–78, 135–138, 268–318)
  - `server/browser-engine/cdp_passive.py` (lines 142–145, 504–543, 600–605, 713–737, 829–892)
  - `server/browser-engine/human_input.py` (lines 139–182, 280–330)
  - `server/browser/engine.ts` (lines 163–174)
  - `server/browser/direct.ts` (lines 12–13)

---

## Overview

The browser streaming and automation stack suffers from **unbounded memory growth under slow VNC links** (OOM risk), **3× redundant full-DOM/AX tree dumps on every page navigation**, **per-call subprocess & full-screen PNG compression overhead**, and **synchronous disk cloning on the Node.js event loop**.

---

## 1. `vnc-proxy.ts`: Zero Backpressure, Double-Copy Hot Path, Unbounded Buffers & RFC Pong Violation

### How the Current Code Works

In `server/browser/vnc-proxy.ts:38-78, 135-138, 268-318`:
1. **Zero backpressure (`lines 294-317`):** Every `vnc.on('data', chunk)` unconditionally writes WebSocket-framed bytes to `socket.write(...)` without checking its boolean return value (`false` = kernel send buffer full) or pausing `vnc` until `socket.once('drain')`. On a slow Wi-Fi/cellular link or stalled client, `x11vnc` streams tens of MB/s of framebuffer updates into Node's heap until **OOM kills the coordinator**.
2. **Double-copy on every framebuffer chunk:** `encodeWsFrame()` allocates a new buffer and copies the entire VNC payload alongside the 2–10 byte WebSocket header on every chunk instead of writing header + payload via `socket.cork()` / two writes (or `writev`).
3. **Unbounded WebSocket fragmentation (`fragChunks`, `line 269`):** Continuation frames (`opcode === 0x0`) push into `fragChunks` with **no total byte cap or frame count cap** — any authenticated client can send endless fragmented frames to OOM the coordinator!
4. **Unbounded `RfbInputFilter.buffer` (`lines 135-138`):** Buffers arbitrary-length RFB messages (`ClientCutText` header declares a `uint32` length up to **4 GiB**!) completely in memory before forwarding or dropping.
5. **RFC 6455 Pong violation:** Echoes incoming Ping payloads back as Pong frames without enforcing the RFC 6455 control-frame maximum of **125 bytes** (or rejecting >125-byte control frames with protocol error `1002`).

### What Needs to Be Tightened

- **Bidirectional backpressure:**
  - When `socket.write(header)` or `socket.write(payload)` returns `false`, call `vnc.pause()` and resume on `socket.once('drain', () => vnc.resume())`. Do the same in reverse (`vnc.write()` returning `false` pauses `socket`).
  - Drop/close stalled VNC clients if `socket.writableLength > 16 * 1024 * 1024` (16 MiB queued outbound).
- **Eliminate payload copies:** Use `socket.cork(); socket.write(wsHeader); socket.write(chunk); socket.uncork();` for server-to-client RFB frames.
- **Hard protocol caps:**
  - Cap assembled WebSocket fragmented messages (`fragBytes <= 1_048_576`, `fragChunks.length <= 64`), closing with WebSocket code `1009 Message Too Big` if exceeded.
  - Cap `RfbInputFilter` internal buffer and `ClientCutText` payload size at **`256 KiB`** (and stream/skip excess bytes rather than buffering 2 GiB!).
  - Reject any WebSocket control frame (`Ping`, `Pong`, `Close`) with payload length `> 125` bytes using close code `1002 Protocol Error`.

---

## 2. `cdp_passive.py`: 3× Full `DOMSnapshot` + `AXTree` Per Navigation, HTTP Churn, $O(M \times K)$ Dedup & Non-Monotonic Timeout

### How the Current Code Works

In `server/browser-engine/cdp_passive.py:142-145, 504-543, 600-605, 713-737, 829-892`:
1. **3× redundant full-tree captures per navigation:** `wait_for_settle()` captures the **entire `DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree`** repeatedly on every settle poll (often 3+ times per navigation on heavy SPAs — adding 1–4 seconds and tens of MB of JSON per click/navigate!).
2. **5 HTTP `/json/list` connections per `observe()`:** Opens up to 5 separate unpooled HTTP requests to Chrome's `/json/list` endpoint during a single `observe()` call.
3. **$O(M \times K)$ bounding-box deduplication:** Nested Python loops compare every candidate interactive element against every already-accepted box (`M × K` comparisons — slow on dense DOMs with 3,000+ nodes).
4. **Infinite `recv()` timeout reset:** The CDP websocket receive loop resets `timeout` on **every incoming CDP event** (e.g., noisy `Network.*` / `Console.*` events from a busy page) instead of computing remaining time against a `time.monotonic()` deadline — so a missing command reply can hang indefinitely!
5. **Missing `proxy=None` on `websockets.connect()` (`lines 142-145`):** Local `ws://127.0.0.1:<cdp_port>` connections inherit `HTTP_PROXY`/`ALL_PROXY` environment variables, breaking or leaking local CDP calls on proxied servers.

### What Needs to Be Tightened

- **Lightweight settle probe:** In `wait_for_settle()`, check a tiny `Runtime.evaluate` / `document.readyState` + DOM mutation counter / text length fingerprint (a few hundred bytes) instead of fetching full `DOMSnapshot` + `FullAXTree`, and capture `DOMSnapshot` + `FullAXTree` **once** after the page settles!
- **Cache target metadata per `observe()`:** Query `/json/list` at most once per `observe()` (or track tabs via CDP `Target.setDiscoverTargets`).
- **Grid-bucketed or capped spatial deduplication:** Quantize bounding boxes into e.g. 16px spatial grid cells (or cap candidate elements before dedup) to reduce $O(M \times K)$ to $O(M)$.
- **Monotonic deadline on CDP RPCs:** Compute `deadline = time.monotonic() + timeout` before entering the `recv()` loop and pass `max(0.01, deadline - time.monotonic())` to every `recv()`, raising `TimeoutError` when `time.monotonic() >= deadline`.
- **Disable proxies on loopback CDP:** Explicitly pass `proxy=None` to `websockets.connect()` and disable proxies on local `urllib`/`http.client` requests to `127.0.0.1`.

---

## 3. `human_input.py`: Redundant `xdotool` Subprocesses, Full-Screen Capture Before Crop & Slow PNG Compression

### How the Current Code Works

In `server/browser-engine/human_input.py:139-182, 280-330`:
1. **2× `xdotool` subprocesses per RPC:** Spawns separate `xdotool mousemove` and `xdotool click` subprocesses (fork+exec+X11-connect twice per click).
2. **Per-call `mss()` handle & full-1920×1200 capture before crop:** Instantiates a fresh `mss.mss()` X11 SHM connection on **every screenshot**, grabs the entire `1920×1200` monitor even when only a smaller viewport region is needed, and calls Pillow `image.save(..., format='PNG', optimize=True)`. `optimize=True` runs full zlib brute-force compression on every frame, burning **150–400ms of CPU per screenshot**!

### What Needs to Be Tightened

- Chain `xdotool` commands in a single invocation (`xdotool mousemove --sync X Y click 1`) or reuse a persistent X11 connection (`python-xlib` XTEST).
- Reuse a persistent `mss` instance per display session (closing on shutdown), pass the exact cropped `monitor = {'left': x, 'top': y, 'width': w, 'height': h}` rectangle directly to `sct.grab(monitor)`, and use `compress_level=1` (with `optimize=False`) or WebP/JPEG quality 85 for fast agent screenshots (cutting capture latency by ~5–10×).

---

## 4. `engine.ts` & `direct.ts`: Blocking `cpSync` Profile Clone & Double JSON Round-Trip

### How the Current Code Works

- `server/browser/engine.ts:163-174`: Copies Chrome user profile directories (often 50–300 MB of caches, LevelDB, SQLite WAL files) synchronously with **`fs.cpSync()`** on the coordinator's main Node.js event loop, freezing all HTTP/SSE/task traffic for seconds — and copying live SQLite `-wal`/`-shm` files mid-write!
- `server/browser/direct.ts:12-13`: Calls `JSON.parse(JSON.stringify(value))` unnecessarily on already-cloned objects (sometimes twice per tool result, including large base64 screenshots!).

### What Needs to Be Tightened

- Replace `cpSync()` with asynchronous `fs.promises.cp` (or dedicated ephemeral per-task profiles with selective cookie/storage import rather than cloning `Cache/`, `Code Cache/`, `Service Worker/`, and `GPUCache/`, which represent >90% of Chrome profile disk size!). Never copy live Chrome `Cache/` directories or active `-wal` files while Chrome holds the profile open.
- Replace `JSON.parse(JSON.stringify(...))` in `direct.ts` with `structuredClone` only where defensive cloning is actually required (and never deep-clone multi-megabyte screenshot buffers).

---

## 5. Verification & Acceptance Criteria

- [ ] **VNC proxy tests:**
  - Slow-consumer mock socket pauses upstream `vnc` stream on `write() === false` and resumes on `'drain'`, keeping queued bytes `< 16 MiB`.
  - Fragmented WebSocket messages `> 1 MiB` close with `1009`; `ClientCutText` declaring `100 MiB` is rejected/bounded; Ping `> 125` bytes closes with `1002`.
- [ ] **CDP & Screenshot benchmarks (`pytest`):**
  - `wait_for_settle()` calls `DOMSnapshot.captureSnapshot` and `Accessibility.getFullAXTree` **at most once** per settled navigation.
  - `cdp_passive.py` times out strictly at the monotonic deadline even under continuous incoming CDP events.
  - Cropped screenshot capture completes in `< 50ms` (with persistent `mss` and `optimize=False`).
- [ ] **Event-loop lag check:** Launching a browser session does not block the Node.js event loop for `> 50ms` (no `cpSync`).
