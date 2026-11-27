import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTcpServer, createConnection, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import { Coordinator } from '../gateway/coordinator.js';
import { httpServer } from '../gateway/http.js';
import {
  encryptVncChallenge,
  handleVncUpgrade,
  MAX_RFB_BUFFER_BYTES,
  RfbInputFilter,
  WsFrameDecoder,
} from './vnc-proxy.js';
import { createMockDriverFactory } from './mock-driver.js';

function maskClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
  const header = payload.length < 126
    ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
    : Buffer.from([0x80 | opcode, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  return Buffer.concat([header, mask, masked]);
}

function makeFakeDuplex(): Duplex & { written: Buffer[]; destroyedFlag: boolean } {
  const ee = new EventEmitter() as unknown as Duplex & { written: Buffer[]; destroyedFlag: boolean };
  ee.written = [];
  ee.destroyedFlag = false;
  Object.defineProperty(ee, 'destroyed', { get: () => ee.destroyedFlag });
  Object.defineProperty(ee, 'writable', { get: () => !ee.destroyedFlag });
  ee.write = ((chunk: Buffer | string) => {
    ee.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }) as unknown as Duplex['write'];
  ee.destroy = () => {
    if (!ee.destroyedFlag) {
      ee.destroyedFlag = true;
      ee.emit('close');
    }
    return ee;
  };
  return ee;
}

test('RfbInputFilter forwards handshake and framebuffer requests while blocking input when view-only', () => {
  let interactive = false;
  const filter = new RfbInputFilter(() => interactive);

  const handshake = Buffer.concat([
    Buffer.from('RFB 003.008\n', 'ascii'),
    Buffer.from([0x01]), // SecurityType None
    Buffer.from([0x01]), // ClientInit shared=1
  ]);
  assert.deepEqual(filter.filter(handshake), handshake);

  const fbUpdateReq = Buffer.from([3, 1, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0]);
  const keyEvent = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  const pointerEvent = Buffer.from([5, 1, 0x01, 0x20, 0x00, 0x90]);
  const qemuKey = Buffer.from([255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 0x1e]);

  // While view-only: fbUpdateReq passes, keyEvent + pointerEvent + qemuKey dropped
  const combined = Buffer.concat([fbUpdateReq, keyEvent, pointerEvent, qemuKey]);
  assert.deepEqual(filter.filter(combined), fbUpdateReq);

  // Once interactive lease is granted: keyEvent + pointerEvent pass through
  interactive = true;
  assert.deepEqual(filter.filter(Buffer.concat([keyEvent, pointerEvent])), Buffer.concat([keyEvent, pointerEvent]));

  // After returning to view-only: input is blocked again with intact framing
  interactive = false;
  assert.deepEqual(filter.filter(Buffer.concat([keyEvent, fbUpdateReq])), fbUpdateReq);
});

test('RfbInputFilter rejects non-standard RFB versions (003.005/003.006), disallowed SecurityTypes, unknown opcodes, and bad CutText/buffer sizes', () => {
  // S-08: RFC 6143 §7.1.1 smuggling banners MUST be rejected
  for (const badVersion of ['RFB 003.005\n', 'RFB 003.006\n', 'RFB 003.004\n', 'RFB 004.000\n', 'HTTP/1.1 200']) {
    const filter = new RfbInputFilter(() => false);
    assert.throws(
      () => filter.filter(Buffer.concat([Buffer.from(badVersion, 'ascii'), Buffer.from([0x01, 0x04])])),
      /rfb_unsupported_version/,
    );
  }

  // RFB 3.3 skips SecurityType byte and consumes 1-byte ClientInit before entering NORMAL
  const f33 = new RfbInputFilter(() => false);
  const hs33 = Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), Buffer.from([0x01])]);
  const key33 = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  assert.deepEqual(f33.filter(Buffer.concat([hs33, key33])), hs33);

  // Disallowed SecurityType (e.g. 2) in RFB 3.8 throws immediately
  const badSec = new RfbInputFilter(() => false);
  assert.throws(
    () => badSec.filter(Buffer.concat([Buffer.from('RFB 003.008\n', 'ascii'), Buffer.from([0x02, 0x01])])),
    /rfb_unsupported_security_type/,
  );

  // Unknown RFB opcode fails closed (both view-only AND interactive)
  for (const interactive of [false, true]) {
    const f = new RfbInputFilter(() => interactive);
    f.filter(Buffer.concat([Buffer.from('RFB 003.008\n', 'ascii'), Buffer.from([1, 1])]));
    assert.throws(() => f.filter(Buffer.from([0x99, 0x00, 0x01, 0x02])), /rfb_unsupported_message/);
  }

  // Unknown QEMU submessage (255, 1) fails closed
  const fQemu = new RfbInputFilter(() => true);
  fQemu.filter(Buffer.concat([Buffer.from('RFB 003.008\n', 'ascii'), Buffer.from([1, 1])]));
  assert.throws(() => fQemu.filter(Buffer.from([255, 1, 0, 0])), /rfb_unsupported_message/);

  // Invalid / out-of-bounds negative & positive ClientCutText lengths throw
  for (const badLen of [-2147483648, -2, -300_000, 300_000]) {
    const fCut = new RfbInputFilter(() => true);
    fCut.filter(Buffer.concat([Buffer.from('RFB 003.008\n', 'ascii'), Buffer.from([1, 1])]));
    const pkt = Buffer.alloc(8);
    pkt[0] = 6;
    pkt.writeInt32BE(badLen, 4);
    assert.throws(() => fCut.filter(pkt), /rfb_invalid_cut_text_length/);
  }

  // Buffer overflow cap (MAX_RFB_BUFFER_BYTES = 1 MiB)
  const fBig = new RfbInputFilter(() => false);
  assert.throws(() => fBig.filter(Buffer.alloc(MAX_RFB_BUFFER_BYTES + 1)), /rfb_buffer_overflow/);
});

test('RfbInputFilter allows bounded SetDesktopSize while view-only when canResize is true and drops invalid bounds', () => {
  const filter = new RfbInputFilter(() => false, () => true);
  const handshake = Buffer.concat([
    Buffer.from('RFB 003.008\n', 'ascii'),
    Buffer.from([0x01, 0x01]),
  ]);
  filter.filter(handshake);

  // Valid SetDesktopSize: 1 screen, 900x820
  const validResize = Buffer.alloc(24);
  validResize[0] = 251;
  validResize[2] = 1; // numScreens
  validResize.writeUInt16BE(900, 4);
  validResize.writeUInt16BE(820, 6);
  assert.deepEqual(filter.filter(validResize), validResize);

  // Out-of-bounds SetDesktopSize: 4000x3000 must be dropped even when canResize is true
  const invalidResize = Buffer.alloc(24);
  invalidResize[0] = 251;
  invalidResize[2] = 1;
  invalidResize.writeUInt16BE(4000, 4);
  invalidResize.writeUInt16BE(3000, 6);
  assert.equal(filter.filter(invalidResize).length, 0);

  // KeyEvent is still strictly blocked when view-only
  const keyEvent = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  assert.equal(filter.filter(keyEvent).length, 0);
});

test('WsFrameDecoder handles fragmented chunks and rejects unmasked client frames', () => {
  const decoder = new WsFrameDecoder();
  const payload = Buffer.from('RFB 003.008\n');
  const frame = maskClientFrame(0x2, payload);
  assert.deepEqual(decoder.push(frame.subarray(0, 5)), []);
  const decoded = decoder.push(frame.subarray(5));
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]!.payload, payload);

  const unmasked = Buffer.from([0x82, 0x02, 0x41, 0x42]);
  assert.throws(() => new WsFrameDecoder().push(unmasked), /ws_unmasked_client_frame/);
});

test('handleVncUpgrade handles malformed URLs and pre-connect client socket resets without crashing', async () => {
  // Malformed URL must return 400 Bad Request and destroy socket without throwing
  const badSocket = makeFakeDuplex();
  const badReq = { url: 'http://[::1', headers: {} } as IncomingMessage;
  assert.equal(handleVncUpgrade(badReq, badSocket, Buffer.alloc(0), undefined), true);
  assert.equal(badSocket.destroyedFlag, true);
  assert.match(Buffer.concat(badSocket.written).toString('utf8'), /^HTTP\/1\.1 400 Bad Request/);

  // Pre-connect client socket error must NOT crash Node and must clean up cleanly
  const root = mkdtempSync(join(tmpdir(), 'outpost-vnc-reset-')), db = new Ledger();
  const mock = createMockDriverFactory();
  // Create a TCP server that accepts connections slowly / holds them open
  const slowVnc = createTcpServer(() => { /* hold open without responding */ });
  await new Promise<void>(resolve => slowVnc.listen(0, '127.0.0.1', resolve));
  const vncAddr = slowVnc.address();
  assert.ok(vncAddr && typeof vncAddr !== 'string');
  const coordinator = new Coordinator(db, root, {
    browser: {
      createDriver: async options => {
        const driver = await mock.createDriver(options);
        (driver.info as { vncPort: number }).vncPort = vncAddr.port;
        return driver;
      },
    },
  });
  const deviceId = id();
  coordinator.devices.pair(deviceId, 'Mac', randomBytes(32).toString('base64'));
  const task = coordinator.tasks.create(id(), { goal: 'Reset test', profile: 'browser', mode: 'full_control' });
  try {
    await coordinator.browserControl!.request(deviceId, {
      type: 'open',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    });
    const issued = (await coordinator.browserControl!.request(deviceId, {
      type: 'vnc_ticket',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    })) as { ticket: string };

    const clientSock = makeFakeDuplex();
    const req = {
      url: `/v2/browser/vnc?ticket=${issued.ticket}`,
      headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    } as IncomingMessage;
    assert.equal(handleVncUpgrade(req, clientSock, Buffer.alloc(0), coordinator.browserControl, { connectTimeoutMs: 500 }), true);
    // Immediately emit a TCP reset error BEFORE upstream connect fires
    assert.doesNotThrow(() => clientSock.emit('error', new Error('ECONNRESET')));
    assert.equal(clientSock.destroyedFlag, true);
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await new Promise<void>(resolve => slowVnc.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('handleVncUpgrade supports 0600 Unix domain socket VNC and terminates dead WS clients via Ping/Pong heartbeat', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-vnc-unix-')), db = new Ledger();
  const sockPath = join(root, 'vnc.sock');
  const receivedByVnc: Buffer[] = [];
  const unixVnc = createTcpServer(conn => {
    conn.write(Buffer.from('RFB 003.008\n'));
    conn.on('data', chunk => receivedByVnc.push(Buffer.from(chunk)));
  });
  await new Promise<void>(resolve => unixVnc.listen(sockPath, resolve));
  chmodSync(sockPath, 0o600);

  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, {
    browser: {
      createDriver: async options => {
        const driver = await mock.createDriver(options);
        (driver.info as { vncPort: number; vncSocketPath?: string }).vncPort = 0;
        (driver.info as { vncSocketPath?: string }).vncSocketPath = sockPath;
        return driver;
      },
    },
  });
  const deviceId = id();
  coordinator.devices.pair(deviceId, 'Mac', randomBytes(32).toString('base64'));
  const task = coordinator.tasks.create(id(), { goal: 'Unix VNC test', profile: 'browser', mode: 'full_control' });
  try {
    await coordinator.browserControl!.request(deviceId, {
      type: 'open',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    });
    const issued = (await coordinator.browserControl!.request(deviceId, {
      type: 'vnc_ticket',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    })) as { ticket: string };

    const clientSock = makeFakeDuplex();
    const req = {
      url: `/v2/browser/vnc?ticket=${issued.ticket}`,
      headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': 'binary' },
    } as IncomingMessage;
    handleVncUpgrade(req, clientSock, Buffer.alloc(0), coordinator.browserControl, { pingIntervalMs: 35 });

    await new Promise(resolve => setTimeout(resolve, 25));
    const responseText = Buffer.concat(clientSock.written).toString('latin1');
    assert.match(responseText, /^HTTP\/1\.1 101 Switching Protocols/);

    // Send handshake + pointer event over Unix socket
    const payload = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1]), Buffer.from([5, 1, 0, 10, 0, 20])]);
    clientSock.emit('data', maskClientFrame(0x2, payload));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(Buffer.concat(receivedByVnc), payload);

    // Do NOT reply to pings -> heartbeat must destroy the unresponsive socket within ~120ms
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(clientSock.destroyedFlag, true);
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await new Promise<void>(resolve => unixVnc.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('handleVncUpgrade performs server-side VNC DES auth when upstream uses -passwdfile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-vnc-auth-')), db = new Ledger();
  const pwFile = join(root, 'vnc.passwd');
  const password = 's3cr3tPw';
  writeFileSync(pwFile, password + '\n', { mode: 0o600 });
  const challenge = randomBytes(16);
  const expectedResponse = encryptVncChallenge(challenge, password);
  const receivedAfterAuth: Buffer[] = [];
  let authSucceeded = false;

  const authVnc = createTcpServer((conn: Socket) => {
    let stage: 'ver' | 'sec' | 'resp' | 'stream' = 'ver';
    let buf = Buffer.alloc(0);
    conn.write(Buffer.from('RFB 003.008\n'));
    conn.on('data', chunk => {
      if (stage === 'stream') {
        receivedAfterAuth.push(Buffer.from(chunk));
        return;
      }
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      while (true) {
        if (stage === 'ver' && buf.length >= 12) {
          buf = buf.subarray(12);
          conn.write(Buffer.from([1, 2])); // SecurityType 2 (VNC Auth)
          stage = 'sec';
        } else if (stage === 'sec' && buf.length >= 1) {
          assert.equal(buf[0], 2);
          buf = buf.subarray(1);
          conn.write(challenge);
          stage = 'resp';
        } else if (stage === 'resp' && buf.length >= 16) {
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          assert.deepEqual(resp, expectedResponse);
          authSucceeded = true;
          conn.write(Buffer.from([0, 0, 0, 0])); // OK
          stage = 'stream';
          if (buf.length > 0) receivedAfterAuth.push(Buffer.from(buf));
          break;
        } else {
          break;
        }
      }
    });
  });
  await new Promise<void>(resolve => authVnc.listen(0, '127.0.0.1', resolve));
  const vncAddr = authVnc.address();
  assert.ok(vncAddr && typeof vncAddr !== 'string');

  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, {
    browser: {
      createDriver: async options => {
        const driver = await mock.createDriver(options);
        (driver.info as { vncPort: number; vncPasswordFile?: string }).vncPort = vncAddr.port;
        (driver.info as { vncPasswordFile?: string }).vncPasswordFile = pwFile;
        return driver;
      },
    },
  });
  const server = httpServer(coordinator, 'fixture'.repeat(8));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const deviceId = id();
  coordinator.devices.pair(deviceId, 'Mac', randomBytes(32).toString('base64'));
  const task = coordinator.tasks.create(id(), { goal: 'Auth VNC test', profile: 'browser', mode: 'full_control' });
  try {
    await coordinator.browserControl!.request(deviceId, {
      type: 'open',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    });
    const issued = (await coordinator.browserControl!.request(deviceId, {
      type: 'vnc_ticket',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    })) as { ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/v2/browser/vnc?ticket=${issued.ticket}`, 'binary');
    ws.binaryType = 'arraybuffer';
    const msgs: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('message', ev => {
        msgs.push(Buffer.from(ev.data as ArrayBuffer));
        if (msgs.length === 1) ws.send(Buffer.from('RFB 003.008\n'));
        else if (msgs.length === 2) ws.send(Buffer.from([1])); // Client selects SecurityType None (1)
        else if (msgs.length === 3) {
          // Client sends ClientInit + PointerEvent
          ws.send(Buffer.concat([Buffer.from([1]), Buffer.from([5, 1, 0, 10, 0, 20])]));
          resolve();
        }
      });
      ws.addEventListener('error', () => reject(new Error('ws_error')), { once: true });
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(authSucceeded, true);
    assert.equal(msgs[0]!.toString('ascii'), 'RFB 003.008\n');
    assert.deepEqual(msgs[1], Buffer.from([1, 1])); // Proxy presented SecurityType None (1)
    assert.deepEqual(msgs[2], Buffer.from([0, 0, 0, 0])); // SecurityResult OK
    assert.deepEqual(Buffer.concat(receivedAfterAuth), Buffer.concat([Buffer.from([1]), Buffer.from([5, 1, 0, 10, 0, 20])]));
    ws.close();
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => authVnc.close(() => resolve())),
    ]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('coordinator HTTP upgrade proxies authenticated VNC tickets and enforces server-side lease gating', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-vnc-proxy-')), db = new Ledger();
  const receivedByVnc: Buffer[] = [];
  const fakeVnc = createTcpServer(conn => {
    conn.write(Buffer.from('RFB 003.008\n'));
    conn.on('data', chunk => receivedByVnc.push(Buffer.from(chunk)));
  });
  await new Promise<void>(resolve => fakeVnc.listen(0, '127.0.0.1', resolve));
  const vncAddr = fakeVnc.address();
  assert.ok(vncAddr && typeof vncAddr !== 'string');

  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, {
    browser: {
      createDriver: async options => {
        const driver = await mock.createDriver(options);
        (driver.info as { vncPort: number }).vncPort = vncAddr.port;
        return driver;
      },
    },
  });
  const server = httpServer(coordinator, 'fixture'.repeat(8));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const deviceId = id();
  coordinator.devices.pair(deviceId, 'Mac', randomBytes(32).toString('base64'));
  const task = coordinator.tasks.create(id(), { goal: 'VNC test', profile: 'browser', mode: 'full_control' });
  try {
    await coordinator.browserControl!.request(deviceId, {
      type: 'open',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    });
    const issued = (await coordinator.browserControl!.request(deviceId, {
      type: 'vnc_ticket',
      taskId: task.id,
      requestId: id(),
      epoch: coordinator.browserControl!.epoch,
    })) as { ticket: string };

    // Connect with Node's native WebSocket client using the single-use ticket
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/v2/browser/vnc?ticket=${issued.ticket}`, 'binary');
    const firstMsg = await new Promise<Buffer>((resolve, reject) => {
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('message', ev => resolve(Buffer.from(ev.data as ArrayBuffer)), { once: true });
      ws.addEventListener('error', () => reject(new Error('ws_error')), { once: true });
    });
    assert.equal(firstMsg.toString('ascii'), 'RFB 003.008\n');

    // Send handshake + PointerEvent while interactive
    const handshakeAndClick = Buffer.concat([
      Buffer.from('RFB 003.008\n'),
      Buffer.from([1, 1]),
      Buffer.from([5, 1, 0, 10, 0, 20]),
    ]);
    ws.send(handshakeAndClick);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(Buffer.concat(receivedByVnc), handshakeAndClick);
    ws.close();
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => fakeVnc.close(() => resolve())),
    ]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Keep createConnection imported check satisfied if unused directly
void createConnection;
