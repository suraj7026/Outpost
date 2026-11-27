import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { chromium, webkit } from 'playwright';
import { openInitialTestChat } from '../chat-test-navigation.mjs';

const root = resolve('desktop/dist');
let vncConnections = 0;
const vncSockets = new Set();

function wsFrame(payload) {
  const buf = Buffer.from(payload);
  if (buf.length < 126) return Buffer.concat([Buffer.from([0x82, buf.length]), buf]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(buf.length, 2);
  return Buffer.concat([hdr, buf]);
}

function decodeClientFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  const out = [];
  while (state.buf.length >= 2) {
    const b1 = state.buf[1];
    let len = b1 & 0x7f, off = 2;
    if (len === 126) { if (state.buf.length < 4) break; len = state.buf.readUInt16BE(2); off = 4; }
    if (state.buf.length < off + 4 + len) break;
    const mask = state.buf.subarray(off, off + 4);
    const data = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) data[i] = state.buf[off + 4 + i] ^ mask[i & 3];
    state.buf = state.buf.subarray(off + 4 + len);
    out.push(data);
  }
  return out;
}

const server = createServer((request, response) => {
  const file = resolve(root, new URL(request.url, 'http://local').pathname.slice(1) || 'index.html');
  if (!file.startsWith(root + '/') || !existsSync(file)) { response.writeHead(404).end(); return; }
  response.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' }[extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
server.on('upgrade', (req, socket) => {
  if (!String(req.url).startsWith('/v2/browser/vnc')) { socket.destroy(); return; }
  vncConnections++;
  vncSockets.add(socket);
  socket.on('close', () => vncSockets.delete(socket));
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: binary\r\n\r\n`,
  );
  // Minimal RFB 3.8 server handshake: version -> security types (None) -> SecurityResult OK -> ServerInit 1280x720
  socket.write(wsFrame(Buffer.from('RFB 003.008\n', 'ascii')));
  const state = { buf: Buffer.alloc(0), step: 0 };
  socket.on('data', chunk => {
    for (const msg of decodeClientFrames(state, chunk)) {
      if (state.step === 0 && msg.length >= 12) {
        state.step = 1;
        socket.write(wsFrame(Buffer.from([1, 1]))); // 1 security type: 1 (None)
      } else if (state.step === 1 && msg.length >= 1) {
        state.step = 2;
        socket.write(wsFrame(Buffer.from([0, 0, 0, 0]))); // SecurityResult OK
      } else if (state.step === 2 && msg.length >= 1) {
        state.step = 3;
        const name = Buffer.from('Remote Chrome', 'utf8');
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(1280, 0); init.writeUInt16BE(720, 2);
        init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1; // 32bpp truecolor
        init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
        init[14] = 16; init[15] = 8; init[16] = 0;
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        socket.write(wsFrame(init));
      }
    }
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
const out = `/tmp/outpost-browser-viewer-${engine.name()}`;
mkdirSync(out, { recursive: true });
let checks = 0;
const check = (value, message) => { assert.ok(value, message); checks++; };

async function openResources(page) {
  const toggle = page.getByRole('button', { name: 'Files, changes and browser', exact: true });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await page.locator('.task-resources').waitFor();
}

try {
  for (const width of [1440, 900]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, colorScheme: 'dark' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const port = server.address().port;
    const beforeVnc = vncConnections;
    await page.addInitScript(({ vncPort }) => {
      const row = (kind, id, data) => ({ kind, id, revision: 1, updatedAt: '2026-11-24T10:00:00Z', data });
      const records = [
        row('task', 'browser-task', { goal: 'Use remote Chrome', profile: 'browser', state: 'running' }),
        row('browser', 'browser-task', { taskId: 'browser-task', state: 'closed', mode: 'direct', engine: 'chrome-x11', url: '' }),
      ];
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f6f5f0';
      ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = '#202428';
      ctx.font = '42px sans-serif';
      ctx.fillText('Remote Google Chrome 1280x720', 70, 130);
      const jpeg = canvas.toDataURL('image/jpeg').split(',')[1];
      window.__frameState = 'closed';
      window.__crashed = false;
      window.__width = 1280;
      window.__height = 720;
      window.__control = null;
      window.__browserRequests = [];
      window.__offline = false;
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: () => 1,
        unregisterCallback() {},
        async invoke(command, args) {
          if (command === 'environment_list') return { registry: { version: 1, legacyMutationsRetired: false, selectedEnvironmentId: null, environments: {} }, legacy: { endpoint: null, pending: false } };
          if (command === 'automatic_updates_status') return { enabled: false, targets: [], activeEnvironmentId: null, servers: [] };
          if (command === 'server_update_status' || command === 'server_update_check') return { environmentId: args?.environmentId ?? null, bundled: { id: "host-aaaaaaaaaaaaaaaaaaaa", size: 1024, sha256: "a".repeat(64) }, server: { schema: 2, updaterReady: true, currentRelease: "host-aaaaaaaaaaaaaaaaaaaa", previousRelease: null, state: "idle", stage: "Ready", operationId: null, targetRelease: null, startedAt: null, updatedAt: null, finishedAt: null, error: null, logTail: null, releases: [] }, updateAvailable: false };
          if (['disconnect', 'set_sidebar_window_controls', 'set_sidebar_window_control_mode', 'set_sidebar_window_control_presentation'].includes(command)) return;
          if (command === 'sidebar_pointer_inside') return false;
          if (command === 'connection_info') return { endpoint: 'Synthetic transport', deviceId: 'fixture', pending: false, nativeSidebar: false };
          if (command === 'stream_events') return new Promise((_, reject) => {
            window.__goOffline = () => { window.__offline = true; reject(new Error('Synthetic disconnect')); };
          });
          if (command.startsWith('plugin:')) return;
          if (command === 'browser_vnc_url') {
            return `ws://127.0.0.1:${vncPort}/v2/browser/vnc?ticket=${args.ticket}`;
          }
          if (command === 'browser_request') {
            const req = args.payload;
            window.__browserRequests.push(req);
            if (req.type === 'open') {
              window.__frameState = 'idle';
              if (req.width) window.__width = req.width;
              if (req.height) window.__height = req.height;
              window.__control = { leaseId: 'fixture-lease', holder: 'fixture', state: 'human', expiresAt: Date.now() + 180000 };
              return { ...window.__control, opened: true, serverNow: Date.now() };
            }
            if (req.type === 'resize') {
              window.__width = req.width;
              window.__height = req.height;
              return { width: req.width, height: req.height, queued: false, serverNow: Date.now() };
            }
            if (req.type === 'reload') {
              window.__crashed = false;
              return { reloaded: true, url: 'https://www.google.com/maps', title: 'Google Maps', crashed: false, resumed: Boolean(req.resume), serverNow: Date.now() };
            }
            if (req.type === 'vnc_ticket') {
              return { ticket: 'a'.repeat(64), taskId: req.taskId, width: window.__width, height: window.__height, backend: 'xvnc', resizable: true, expiresAt: Date.now() + 30000, serverNow: Date.now() };
            }
            if (req.type === 'close') {
              window.__frameState = 'closed';
              window.__control = { leaseId: 'fixture-lease', holder: 'fixture', state: 'released', expiresAt: 0 };
              return { closed: true, serverNow: Date.now() };
            }
            if (req.type === 'take') {
              window.__control = { leaseId: 'fixture-lease', holder: 'fixture', state: 'human', expiresAt: Date.now() + 180000 };
              return { ...window.__control, serverNow: Date.now() };
            }
            if (req.type === 'release') {
              window.__control = { leaseId: 'fixture-lease', holder: 'fixture', state: 'released', expiresAt: 0 };
              return { ...window.__control, resumed: Boolean(req.resume), serverNow: Date.now() };
            }
            if (req.type === 'renew') {
              window.__control.expiresAt = Date.now() + 180000;
              return { ...window.__control, serverNow: Date.now() };
            }
            return { ...window.__control, serverNow: Date.now() };
          }
          if (command === 'query') {
            if (window.__offline) throw new Error('Synthetic offline');
            if (args.kind === 'snapshot') return { protocolVersion: 1, cursor: 1, records };
            if (args.kind === 'runtime') return { configured: true, model: 'fixture:cloud', browserEngine: 'chrome-x11', browserDirect: true, browserTakeover: !location.search.includes('takeover=0'), browserVnc: true };
            if (args.kind === 'models') return { models: ['fixture:cloud'], defaultModel: 'fixture:cloud' };
            if (args.kind === 'events') return { events: [], nextCursor: 1, hasMore: false };
            if (args.kind === 'workspace.files') return { files: [], truncated: false };
            if (args.kind === 'browser.frame') {
              const active = window.__frameState !== 'closed';
              return {
                frame: active && args.payload?.includeImage !== false ? jpeg : null,
                unchanged: active && args.payload?.includeImage === false,
                frameId: active ? crypto.randomUUID() : undefined,
                capturedAt: active ? new Date().toISOString() : null,
                width: window.__width,
                height: window.__height,
                vncAvailable: active,
                crashed: window.__crashed,
                backend: 'xvnc',
                resizable: true,
                serverNow: Date.now(),
                controlEpoch: 'fixture-epoch',
                control: structuredClone(window.__control),
                session: {
                  state: window.__frameState,
                  mode: window.__control?.state === 'human' ? 'human' : 'direct',
                  url: active ? 'https://www.google.com/maps' : '',
                  width: window.__width,
                  height: window.__height,
                  crashed: window.__crashed,
                },
              };
            }
          }
          throw new Error(`Unexpected IPC ${command}`);
        },
      };
    }, { vncPort: port });

    await page.goto(`http://127.0.0.1:${port}`);
    await openInitialTestChat(page);
    await page.getByRole('textbox', { name: 'Message Outpost' }).waitFor();
    await openResources(page);

    const viewer = page.getByRole('region', { name: 'Remote Chrome', exact: true });
    await viewer.getByRole('button', { name: 'Open Browser', exact: true }).waitFor();
    check(await viewer.getByText('Desktop Chrome · persistent profile & saved logins').isVisible(), 'Chrome X11 runtime is shown without Camoufox references');

    // User opens Chrome directly; live noVNC connects once and fills full pane height (not a short 16:9 rectangle)
    await viewer.getByRole('button', { name: 'Open Browser', exact: true }).click();
    await viewer.getByRole('button', { name: 'Hand back & continue', exact: true }).waitFor();
    await viewer.locator('.browser-vnc-stage[data-connected="true"] canvas').waitFor();
    await page.waitForTimeout(800);
    const frameBox = await viewer.locator('.browser-frame').boundingBox();
    check(frameBox && frameBox.height > 700, `Browser fills full side-panel height instead of short 16:9 box (got height=${frameBox?.height})`);
    check(vncConnections - beforeVnc === 1, `Live noVNC stayed stably connected without reconnect loop (connections=${vncConnections - beforeVnc})`);
    check(await page.evaluate(() => window.__browserRequests.some(r => r.type === 'open' && r.url === 'https://www.google.com' && r.height > 500)), 'Open Browser sends pane dimensions in signed open request');

    // Full-window browser expands edge-to-edge across the viewport without reconnecting live noVNC
    await viewer.getByRole('button', { name: 'Open browser full window' }).click();
    await page.locator('.workspace-panel[data-full-window="true"]').waitFor();
    const fullBox = await viewer.boundingBox();
    check(fullBox && Math.abs(fullBox.width - width) <= 2 && Math.abs(fullBox.height - 960) <= 2, 'Full-window browser fills the entire desktop window');
    await viewer.getByRole('button', { name: 'Hand back & continue', exact: true }).waitFor();
    await viewer.locator('.browser-vnc-stage[data-connected="true"] canvas').waitFor();
    await page.waitForTimeout(450);
    check(vncConnections - beforeVnc === 1, 'Entering full-window keeps the same live noVNC connection without reconnect');
    check(await page.evaluate(() => window.__browserRequests.some(r => r.type === 'resize' && r.width >= 850)), 'Expanding to full-window sends dynamic resize request');
    await viewer.getByRole('button', { name: 'Exit full window' }).click();
    check(await page.locator('.workspace-panel[data-full-window="true"]').count() === 0, 'Exiting full-window returns cleanly to split view');

    // Overflow popover exposes Sync clipboard, Return control (keep paused), Reload tab, and Close remote Chrome
    await viewer.getByRole('button', { name: 'More browser options', exact: true }).click();
    check(await viewer.getByText('Sync clipboard', { exact: true }).isVisible(), 'Overflow menu shows Sync clipboard during live control');
    check(await viewer.getByText('Return control (keep paused)', { exact: true }).isVisible(), 'Overflow menu offers Return control without auto-resume');
    await viewer.getByRole('button', { name: 'More browser options', exact: true }).click();

    // Hand back & continue releases lease with resume=true while keeping live view connected
    await viewer.getByRole('button', { name: 'Hand back & continue', exact: true }).click();
    await viewer.getByRole('button', { name: 'Take control', exact: true }).waitFor();
    await viewer.locator('.browser-vnc-stage[data-connected="true"] canvas').waitFor();
    check(await page.evaluate(() => window.__browserRequests.some(r => r.type === 'release' && r.resume === true)), 'Hand back & continue sends atomic release with resume=true');

    // Close Chrome cleanly via overflow menu
    await viewer.getByRole('button', { name: 'More browser options', exact: true }).click();
    await viewer.getByText('Close remote Chrome', { exact: true }).click();
    await viewer.getByRole('button', { name: 'Open Browser', exact: true }).waitFor();
    check(await page.evaluate(() => window.__browserRequests.some(r => r.type === 'close')), 'Close button closes remote Chrome');
    check(errors.length === 0, errors.join('\n'));
    await page.close();
  }
  console.log(`${checks} remote Chrome viewer checks passed (${engine.name()})`);
} finally {
  await browser.close();
  for (const sock of vncSockets) sock.destroy();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
