import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Ledger } from '../core/ledger.js';
import { Coordinator } from '../gateway/coordinator.js';
import { httpServer } from '../gateway/http.js';
import { ServerUpdater, applyUploadSigningPayload } from './updater.js';

function signHttpRequest(method: string, path: string, body: Buffer, privateKey: KeyObject): string {
  const sha = createHash('sha256').update(body).digest('hex');
  const payload = Buffer.from(['outpost-http-v2', method.toUpperCase(), path, sha].join('\n'), 'utf8');
  return sign(null, payload, privateKey).toString('base64');
}

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-updater-http-'));
  const updateDir = join(dir, 'update');
  const socketPath = join(dir, 'control.sock');
  const db = new Ledger(join(dir, 'ledger.sqlite'));
  const internalToken = 't'.repeat(64);
  const coordinator = new Coordinator(db, dir, {
    environment: { label: 'Test Server', runtimeRelease: 'host-11111111111111111111', allowLegacyProtocol: false },
    updater: { updateDir, socketPath },
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
  const deviceId = randomUUID();
  coordinator.devices.pair(deviceId, 'Mac', pubRaw);
  const server = httpServer(coordinator, '', { internalToken });
  return { dir, updateDir, socketPath, db, coordinator, server, privateKey, deviceId, internalToken };
}

async function listenHttp(server: ReturnType<typeof httpServer>): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
  return addr.port;
}

function startMockSocket(socketPath: string, handler: (msg: string) => Record<string, unknown>) {
  const actions: string[] = [];
  const srv = createNetServer(conn => {
    const chunks: Buffer[] = [];
    conn.on('data', c => chunks.push(Buffer.from(c)));
    conn.on('end', () => {
      const msg = Buffer.concat(chunks).toString('utf8').trim();
      actions.push(msg);
      conn.end(JSON.stringify(handler(msg)) + '\n');
    });
  });
  return new Promise<{ close: () => Promise<void>; actions: string[] }>(resolve => {
    srv.listen(socketPath, () => {
      resolve({
        actions,
        close: () => new Promise<void>(done => srv.close(() => done())),
      });
    });
  });
}

test('v2 update.status reports updaterReady false before socket exists and reads status.json once ready', async () => {
  const f = createFixture();
  try {
    const port = await listenHttp(f.server);
    const queryStatus = async () => {
      const body = Buffer.from(JSON.stringify({
        protocolVersion: 2,
        environmentId: f.coordinator.environment.environmentId,
        deviceId: f.deviceId,
        issuedAt: Date.now(),
        type: 'update.status',
        payload: {},
      }));
      const sig = signHttpRequest('POST', '/v2/query', body, f.privateKey);
      const res = await fetch(`http://127.0.0.1:${port}/v2/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-outpost-signature': sig },
        body,
      });
      assert.equal(res.status, 200);
      return res.json() as Promise<Record<string, unknown>>;
    };

    const before = await queryStatus();
    assert.equal(before.updaterReady, false);
    assert.equal(before.currentRelease, 'host-11111111111111111111');
    assert.equal(before.state, 'idle');

    const sock = await startMockSocket(f.socketPath, () => ({ ok: true }));
    try {
      const after = await queryStatus();
      assert.equal(after.updaterReady, true);
    } finally {
      await sock.close();
    }
  } finally {
    f.server.close();
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('POST /internal/drain enforces bearer token and triggers in-memory soft drain without SQLite writes', async () => {
  const f = createFixture();
  try {
    const port = await listenHttp(f.server);
    const unauth = await fetch(`http://127.0.0.1:${port}/internal/drain`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);
    assert.equal(f.coordinator.maintenance.holding, false);

    const ok = await fetch(`http://127.0.0.1:${port}/internal/drain`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.internalToken}` },
      body: '{}',
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { draining: true, idle: true });
    assert.equal(f.coordinator.maintenance.holding, true);
    // Crucial: zero sticky state written to SQLite!
    assert.equal(f.db.get('runtime_update', 'server'), undefined);
    assert.equal(f.db.get('maintenance_checkpoint', 'server'), undefined);
  } finally {
    f.server.close();
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('POST /v2/update/apply streams verified tarball to incoming dir, rejects bad checksum/replay, and triggers socket', async () => {
  const f = createFixture();
  const sock = await startMockSocket(f.socketPath, () => ({ ok: true, started: true }));
  try {
    const port = await listenHttp(f.server);
    const tarball = Buffer.from('synthetic-release-tar-gz-bytes');
    const sha256 = createHash('sha256').update(tarball).digest('hex');
    const releaseId = 'host-22222222222222222222';
    const manifestB64 = Buffer.from(JSON.stringify({ id: releaseId, sha256, size: tarball.length })).toString('base64');

    const sendUpload = async (bodyBytes: Buffer, issuedAt = Date.now(), customSig?: string) => {
      const payload = applyUploadSigningPayload(f.coordinator.environment.environmentId, f.deviceId, issuedAt, sha256, manifestB64);
      const signature = customSig ?? sign(null, payload, f.privateKey).toString('base64');
      return fetch(`http://127.0.0.1:${port}/v2/update/apply`, {
        method: 'POST',
        headers: {
          'content-type': 'application/gzip',
          'x-outpost-device-id': f.deviceId,
          'x-outpost-environment-id': f.coordinator.environment.environmentId,
          'x-outpost-issued-at': String(issuedAt),
          'x-outpost-sha256': sha256,
          'x-outpost-manifest': manifestB64,
          'x-outpost-signature': signature,
        },
        body: new Uint8Array(bodyBytes),
      });
    };

    // Wrong checksum rejected before socket trigger.
    const badHash = await sendUpload(Buffer.from('tampered-bytes'));
    assert.equal(badHash.status, 400);
    assert.equal(sock.actions.length, 0);

    // Valid upload streams cleanly and triggers socket.
    const ts = Date.now();
    const res = await sendUpload(tarball, ts);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { ok: true, started: true, releaseId });
    assert.equal(sock.actions.length, 1);
    assert.deepEqual(JSON.parse(sock.actions[0]!), { action: 'apply' });
    assert.ok(existsSync(join(f.updateDir, 'incoming', 'incoming.tar.gz')));
    assert.equal(readFileSync(join(f.updateDir, 'incoming', 'incoming.tar.gz')).equals(tarball), true);
    assert.equal(JSON.parse(readFileSync(join(f.updateDir, 'incoming', 'incoming.json'), 'utf8')).id, releaseId);

    // Exact replay rejected.
    const replay = await sendUpload(tarball, ts);
    assert.equal(replay.status, 409);
    assert.equal(sock.actions.length, 1);
  } finally {
    await sock.close();
    f.server.close();
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('POST /v2/update/rollback triggers rollback over control socket', async () => {
  const f = createFixture();
  const sock = await startMockSocket(f.socketPath, () => ({ ok: true, started: true }));
  try {
    const port = await listenHttp(f.server);
    writeFileSync(join(f.dir, 'dummy'), 'ok');
    const body = Buffer.from(JSON.stringify({
      protocolVersion: 2,
      environmentId: f.coordinator.environment.environmentId,
      deviceId: f.deviceId,
      issuedAt: Date.now(),
      type: 'update.rollback',
      payload: {},
    }));
    const sig = signHttpRequest('POST', '/v2/update/rollback', body, f.privateKey);
    const res = await fetch(`http://127.0.0.1:${port}/v2/update/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-outpost-signature': sig },
      body,
    });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { ok: true, started: true });
    assert.equal(sock.actions.length, 1);
    assert.deepEqual(JSON.parse(sock.actions[0]!), { action: 'rollback' });
  } finally {
    await sock.close();
    f.server.close();
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

function makeMockRequest(stream: PassThrough): IncomingMessage & { triggerTimeout: () => void; setTimeoutCalledWith: number[] } {
  const req = stream as unknown as IncomingMessage & { triggerTimeout: () => void; setTimeoutCalledWith: number[] };
  req.complete = false;
  req.setTimeoutCalledWith = [];
  req.setTimeout = (msecs: number) => {
    req.setTimeoutCalledWith.push(msecs);
    return req;
  };
  req.triggerTimeout = () => { req.emit('timeout'); };
  return req;
}

test('ServerUpdater serializes concurrent uploads, rejects oversized payloads cleanly (413), handles timeout (408), and cleans up on socket refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-updater-unit-'));
  const updateDir = join(dir, 'update');
  const socketPath = join(dir, 'control.sock');
  let socketReply: Record<string, unknown> = { ok: true, started: true };
  const sock = await startMockSocket(socketPath, () => socketReply);
  try {
    const updater = new ServerUpdater({ updateDir, socketPath, maxUploadBytes: 32, uploadTimeoutMs: 5_000 });
    const releaseId = 'host-33333333333333333333';
    const goodBytes = Buffer.from('small-valid-tarball');
    const goodSha = createHash('sha256').update(goodBytes).digest('hex');
    const manifestBytes = Buffer.from(JSON.stringify({ id: releaseId, sha256: goodSha, size: goodBytes.length }));

    // 1. Concurrent upload returns 409 update_in_progress while first upload is streaming.
    const stream1 = new PassThrough();
    const req1 = makeMockRequest(stream1);
    const p1 = updater.stageAndApply(req1, goodSha, manifestBytes);
    stream1.write(goodBytes.subarray(0, 5));

    const stream2 = new PassThrough();
    const req2 = makeMockRequest(stream2);
    await assert.rejects(
      () => updater.stageAndApply(req2, goodSha, manifestBytes),
      (err: any) => err?.code === 'update_in_progress' && err?.status === 409,
    );

    req1.complete = true;
    stream1.end(goodBytes.subarray(5));
    const applied = await p1;
    assert.deepEqual(applied, { ok: true, started: true, releaseId });
    assert.equal(readFileSync(join(updateDir, 'incoming', 'incoming.tar.gz')).equals(goodBytes), true);

    // 2. Running status pre-check rejects before streaming body.
    mkdirSync(updateDir, { recursive: true });
    writeFileSync(join(updateDir, 'status.json'), JSON.stringify({ state: 'running', stage: 'Applying' }));
    const streamRunning = new PassThrough();
    await assert.rejects(
      () => updater.stageAndApply(makeMockRequest(streamRunning), goodSha, manifestBytes),
      (err: any) => err?.code === 'update_in_progress' && err?.status === 409,
    );
    writeFileSync(join(updateDir, 'status.json'), JSON.stringify({ state: 'idle', stage: 'Ready' }));

    // 3. Oversized payload pauses req (does not destroy socket) and rejects with 413, removing .part files.
    const streamBig = new PassThrough();
    const reqBig = makeMockRequest(streamBig);
    let destroyedBig = false;
    const origDestroy = streamBig.destroy.bind(streamBig);
    streamBig.destroy = ((...args: Parameters<typeof origDestroy>) => { destroyedBig = true; return origDestroy(...args); }) as typeof streamBig.destroy;
    const bigPromise = updater.stageAndApply(reqBig, goodSha, manifestBytes);
    streamBig.write(Buffer.alloc(40, 0x41));
    await assert.rejects(
      () => bigPromise,
      (err: any) => err?.code === 'payload_too_large' && err?.status === 413,
    );
    assert.equal(destroyedBig, false, 'Oversized upload must pause req rather than abruptly destroying TCP socket');
    assert.equal(readdirSync(join(updateDir, 'incoming')).filter(f => f.endsWith('.part')).length, 0);

    // 4. Stalled upload timeout rejects cleanly with 408 and cleans up .part files.
    const streamStall = new PassThrough();
    const reqStall = makeMockRequest(streamStall);
    const stallPromise = updater.stageAndApply(reqStall, goodSha, manifestBytes);
    streamStall.write(Buffer.from('partial'));
    reqStall.triggerTimeout();
    await assert.rejects(
      () => stallPromise,
      (err: any) => err?.code === 'upload_timeout' && err?.status === 408,
    );
    assert.equal(readdirSync(join(updateDir, 'incoming')).filter(f => f.endsWith('.part')).length, 0);

    // 5. Socket refusal removes newly staged incoming files so stale payloads are not left behind.
    socketReply = { ok: false, error: 'systemd_failed' };
    const streamRefused = new PassThrough();
    const reqRefused = makeMockRequest(streamRefused);
    const refusedPromise = updater.stageAndApply(reqRefused, goodSha, manifestBytes);
    reqRefused.complete = true;
    streamRefused.end(goodBytes);
    await assert.rejects(
      () => refusedPromise,
      (err: any) => err?.code === 'updater_refused' && err?.status === 502,
    );
    assert.equal(existsSync(join(updateDir, 'incoming', 'incoming.tar.gz')), false);
    assert.equal(existsSync(join(updateDir, 'incoming', 'incoming.json')), false);
  } finally {
    await sock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
