import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import { httpRequestSigningPayload } from '../environment/contracts.js';
import { Coordinator } from './coordinator.js';
import { httpServer } from './http.js';
for (const mode of [undefined,'ask_permission','auto','full_control']) test(`signed clients converge with ${mode ?? 'default'} preserves control mode, routine reads and durable evidence`,async () => {
  const root = mkdtempSync(join(tmpdir(),'outpost-http-')), db = new Ledger(join(root,'db.sqlite')), coordinator = new Coordinator(db,root), token = 'fixture-token-'.repeat(4);
  const server = httpServer(coordinator,token); await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`;
  const mac = { id: id(),keys: generateKeyPairSync('ed25519') }, phone = { id: id(),keys: generateKeyPairSync('ed25519') };
  const pub = (device: typeof mac) => device.keys.publicKey.export({ format: 'der',type: 'spki' }).subarray(-32).toString('base64');
  const request = async (path: string, value: object, device = mac) => { const bytes = Buffer.from(JSON.stringify(value)); return fetch(base+path,{ method: 'POST',headers: { 'x-outpost-signature': sign(null,httpRequestSigningPayload('POST',path,bytes),device.keys.privateKey).toString('base64') },body: bytes }); };
  const query = (type: string, payload: object = {}, device = mac) => ({ deviceId: device.id,issuedAt: Date.now(),type,payload });
  const command = (type: string, aggregateId: string, expectedRevision: number, payload: object) => ({ protocolVersion: 1,commandId: id(),idempotencyKey: id(),deviceId: mac.id,issuedAt: Date.now(),type,aggregateId,expectedRevision,payload });
  try {
    assert.equal((await request('/v1/pair',{ deviceId: mac.id,name: 'Mac',publicKey: pub(mac),token })).status,200);
    assert.equal((await request('/v1/pair-device',query('pair',{ deviceId: phone.id,name: 'Phone',publicKey: pub(phone) }))).status,200);
    const taskId = id(), create = command('task.create',taskId,0,{ goal: 'Read fixture',profile: 'code',...(mode ? { mode } : {}) });
        assert.notEqual((await fetch(base+'/v1/commands',{ method: 'POST',body: JSON.stringify(create) })).status,200);
        assert.equal(db.list('task').length,0);
    assert.equal((await request('/v1/commands',create)).status,200); assert.equal((await request('/v1/commands',create)).status,200);
    assert.equal(db.need('policy',taskId).data.mode,mode === 'full_control' ? 'full_control' : 'auto');
    await coordinator.drain();
    const proposal = command('action.propose',taskId,1,{ tool: 'system.inspect',arguments: {} });
    assert.equal((await request('/v1/commands',proposal)).status,200); await coordinator.drain();
    const action = db.list('action')[0]!;
    assert.equal(db.need('operation',action.id).data.state,'handled');
    assert.equal(action.data.state,'authorized');
    assert.equal(db.list('inbox').length,0);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM outbox WHERE topic='notice'").get()?.n,0);
    assert.equal((await request('/v1/commands',command('approval.decide',action.id,1,{ nonce: action.data.nonce,actionDigest: action.data.actionDigest,decision: 'approve' }))).status,409);
    assert.equal((await request('/v1/commands',command('action.dispatch',action.id,action.revision,{}))).status,200); await coordinator.drain(); await coordinator.waitForDispatches();
    assert.equal(db.need('action',action.id).data.state,'succeeded');
    assert.equal((await request('/v1/commands',command('policy.change',taskId,1,{ mode: 'ask_permission' }))).status,200);
    assert.equal(db.need('policy',taskId).data.mode,'auto');
    assert.notEqual((await request('/v1/commands',command('policy.change',taskId,1,{ mode: 'auto' }))).status,200);
    const bytes = Buffer.from('invoice,total\nfixture,4200\n'), hash = createHash('sha256').update(bytes).digest('hex');
    const begin = await request('/v1/commands',command('artifact.begin',taskId,0,{ name: 'fixture.csv',mime: 'text/csv',size: bytes.length,hash }));
    const upload = await begin.json() as { id: string };
    const chunk = command('artifact.chunk',upload.id,0,{ offset: 0,base64: bytes.toString('base64') });
    assert.equal((await request('/v1/commands',chunk)).status,200);
    assert.equal((await request('/v1/commands',chunk)).status,200);
    assert.equal((await request('/v1/commands',command('artifact.complete',upload.id,0,{}))).status,200);
    const downloaded = await request('/v1/artifact',query('artifact',{ artifactId: upload.id },phone),phone);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
    const one = await (await request('/v1/query',query('snapshot'))).json();
    const two = await (await request('/v1/query',query('snapshot',{},phone),phone)).json(); assert.deepEqual(one,two);
    assert.equal(db.list('task').length,1);
    coordinator.devices.revoke(phone.id,1); assert.notEqual((await request('/v1/query',query('snapshot',{},phone),phone)).status,200);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); rmSync(root,{ recursive: true,force: true }); }
});

test('tools query works without a taskId, matches task catalogue, and has no side effects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-tools-query-'));
  const db = new Ledger(join(root, 'db.sqlite'));
  const coordinator = new Coordinator(db, root, {
    hosts: { token: 't'.repeat(32), endpoints: { main: 'http://127.0.0.1:9999' } },
  });
  const server = httpServer(coordinator, 'unused');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const keys = generateKeyPairSync('ed25519'), deviceId = id();
  coordinator.devices.pair(deviceId, 'fixture', keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'));
  const post = async (path: string, body: object) => {
    const bytes = Buffer.from(JSON.stringify(body));
    return fetch(base + path, { method: 'POST', headers: { 'x-outpost-signature': sign(null, httpRequestSigningPayload('POST', path, bytes), keys.privateKey).toString('base64') }, body: bytes });
  };
  try {
    assert.equal(db.list('task').length, 0);
    const baseCatalogue = coordinator.query('tools', {});
    assert.ok(Array.isArray(baseCatalogue));
    const names = baseCatalogue.map(tool => (tool as { name: string }).name);
    for (const required of ['file.read', 'file.write', 'command.run', 'system.inspect', 'automation.list', 'automation.save', 'automation.set_paused', 'host.execute', 'recovery.inspect']) {
      assert.ok(names.includes(required), `Missing tool ${required}`);
    }
    assert.equal(db.list('task').length, 0, 'Task-independent tools query must not create tasks');
    assert.equal(existsSync(join(root, 'workspaces')), false, 'Task-independent tools query must not create workspaces');

    const v1 = await post('/v1/query', { deviceId, issuedAt: Date.now(), type: 'tools', payload: {} });
    assert.equal(v1.status, 200);
    assert.deepEqual(await v1.json(), baseCatalogue);

    const v2 = await post('/v2/query', { protocolVersion: 2, environmentId: coordinator.environment.environmentId, deviceId, issuedAt: Date.now(), type: 'tools', payload: {} });
    assert.equal(v2.status, 200);
    assert.deepEqual(await v2.json(), baseCatalogue);

    assert.throws(() => coordinator.query('tools', { taskId: id() }));
    assert.throws(() => coordinator.query('tools', { unexpected: true }));

    const taskId = id();
    coordinator.tasks.create(taskId, { goal: 'Check catalogue parity', profile: 'code' });
    assert.deepEqual(coordinator.query('tools', { taskId }), baseCatalogue);
  } finally {
    await coordinator.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('S-05: domain-separated Ed25519 signatures reject cross-route replay, raw-body sigs, and mismatched route types', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-s05-http-'));
  const db = new Ledger(join(root, 'db.sqlite'));
  const coordinator = new Coordinator(db, root, { browser: {} });
  const internalToken = 'drain-token-'.repeat(4);
  const server = httpServer(coordinator, 'unused', { internalToken });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const keys = generateKeyPairSync('ed25519'), deviceId = id();
  coordinator.devices.pair(deviceId, 'Mac', keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'));
  const envId = coordinator.environment.environmentId;
  const signFor = (path: string, bytes: Buffer) =>
    sign(null, httpRequestSigningPayload('POST', path, bytes), keys.privateKey).toString('base64');
  try {
    // 1) A signature minted for /v2/query MUST be rejected when replayed verbatim to privileged routes.
    const body = Buffer.from(JSON.stringify({
      protocolVersion: 2, environmentId: envId, deviceId, issuedAt: Date.now(), type: 'agent', payload: { type: 'catalogue' },
    }));
    const querySig = signFor('/v2/query', body);
    for (const target of ['/v2/agent', '/v2/pair-device', '/v2/browser', '/v2/stream', '/v2/artifact', '/v2/update/rollback']) {
      const replay = await fetch(base + target, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-outpost-signature': querySig },
        body,
      });
      assert.equal(replay.status, 409, `Replay to ${target} must fail signature verification`);
      assert.equal((await replay.json() as { error: string }).error, 'invalid_signature');
    }

    // 2) Legacy raw-body signature without domain separation MUST be rejected on both /v1 and /v2.
    for (const [path, envelope] of [
      ['/v1/query', { deviceId, issuedAt: Date.now(), type: 'snapshot', payload: {} }],
      ['/v2/query', { protocolVersion: 2, environmentId: envId, deviceId, issuedAt: Date.now(), type: 'snapshot', payload: {} }],
    ] as const) {
      const rawBytes = Buffer.from(JSON.stringify(envelope));
      const rawSig = sign(null, rawBytes, keys.privateKey).toString('base64');
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-outpost-signature': rawSig },
        body: rawBytes,
      });
      assert.equal(res.status, 409);
      assert.equal((await res.json() as { error: string }).error, 'invalid_signature');
    }

    // 3) /v2/query rejects privileged/disallowed types even when properly signed for /v2/query.
    for (const badType of ['agent', 'pair', 'browser', 'update.rollback', 'download', 'subscribe']) {
      const badBytes = Buffer.from(JSON.stringify({
        protocolVersion: 2, environmentId: envId, deviceId, issuedAt: Date.now(), type: badType, payload: {},
      }));
      const res = await fetch(base + '/v2/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-outpost-signature': signFor('/v2/query', badBytes) },
        body: badBytes,
      });
      assert.equal(res.status, 400, `/v2/query must reject type ${badType}`);
      assert.equal((await res.json() as { error: string }).error, 'invalid_query_type');
    }

    // 4) Privileged endpoints reject mismatched parsed.type even with valid route signature.
    for (const [path, wrongType] of [
      ['/v2/agent', 'snapshot'],
      ['/v2/browser', 'snapshot'],
      ['/v2/pair-device', 'agent'],
      ['/v2/stream', 'snapshot'],
      ['/v2/artifact', 'agent'],
      ['/v2/update/rollback', 'agent'],
    ] as const) {
      const wrongBytes = Buffer.from(JSON.stringify({
        protocolVersion: 2, environmentId: envId, deviceId, issuedAt: Date.now(), type: wrongType, payload: {},
      }));
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-outpost-signature': signFor(path, wrongBytes) },
        body: wrongBytes,
      });
      assert.equal(res.status, 400, `${path} must reject type ${wrongType}`);
      assert.equal((await res.json() as { error: string }).error, 'invalid_request_type');
    }

    // 5) POST /internal/drain & POST /internal/drain/cancel enforce auth and toggle soft drain.
    assert.equal((await fetch(base + '/internal/drain/cancel', { method: 'POST' })).status, 401);
    const drainRes = await fetch(base + '/internal/drain', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalToken}` },
    });
    assert.equal(drainRes.status, 200);
    assert.equal(coordinator.maintenance.holding, true);
    const cancelRes = await fetch(base + '/internal/drain/cancel', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalToken}` },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json() as { draining: boolean }).draining, false);
    assert.equal(coordinator.maintenance.holding, false);

    // 6) Malformed VNC upgrade URL returns HTTP 400/404 cleanly without crashing the server.
    const rawReply = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port: address.port }, () => {
        sock.write('GET http://[::1 HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      let out = '';
      sock.on('data', chunk => { out += chunk.toString('utf8'); });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(rawReply, /^HTTP\/1\.1 (400|404) /);
    // Server stays healthy after malformed upgrade.
    assert.equal((await fetch(base + '/health')).status, 200);
  } finally {
    await coordinator.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
