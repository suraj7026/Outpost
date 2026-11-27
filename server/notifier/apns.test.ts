import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http2';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import { APNS_JWT_TTL_MS, clearAPNsCaches, getAPNsJwt, Notifications, sendAPNs } from './apns.js';

test('invalid APNs tokens retire without losing the authoritative inbox',async () => {
  const db = new Ledger(), notifier = new Notifications(db);
  db.put('device','phone',0,{ revoked: false }); db.put('inbox','notice',0,{ state: 'pending',title: 'Private command omitted from push' });
  notifier.register('phone','a'.repeat(64),'dev.outpost.ios','sandbox'); let sends = 0;
  const config = { teamId: 'fixture',keyId: 'fixture',privateKeyPEM: 'not used',topic: 'dev.outpost.ios',environment: 'sandbox' as const };
  const transport = async () => { sends++; return { status: 410,reason: 'Unregistered' }; };
  await notifier.deliver('notice',config,transport); await notifier.deliver('notice',config,transport);
  assert.equal(sends,1); assert.equal(db.need('inbox','notice').data.state,'pending'); assert.equal(db.list('push_token')[0]?.data.disabled,true); db.close();
});

test('APNs caches ES256 JWT for 45 minutes, reuses persistent HTTP/2 session, validates inputs, and serializes deliver()', async () => {
  clearAPNsCaches();
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyPEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const baseConfig = { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKeyPEM, topic: 'dev.outpost.ios', environment: 'sandbox' as const };

  // 1) JWT caching within 45 minutes and rotation after 45 minutes.
  const t0 = 1_700_000_000_000;
  const jwt1 = getAPNsJwt(baseConfig, t0);
  const jwt2 = getAPNsJwt(baseConfig, t0 + 10 * 60_000);
  const jwt3 = getAPNsJwt(baseConfig, t0 + APNS_JWT_TTL_MS - 1);
  assert.equal(jwt1, jwt2);
  assert.equal(jwt1, jwt3);
  const jwtRotated = getAPNsJwt(baseConfig, t0 + APNS_JWT_TTL_MS);
  assert.notEqual(jwtRotated, jwt1);

  // 2) Input validation rejects malformed tokens and non-UUID / CRLF noticeIds before touching network.
  const validToken = 'ab'.repeat(32);
  const validNoticeId = id();
  for (const badToken of ['short', 'z'.repeat(64), `${validToken}\r\nX-Inject: 1`, 'a'.repeat(201)]) {
    await assert.rejects(() => sendAPNs(badToken, validNoticeId, baseConfig), /invalid_push_token/);
  }
  for (const badNotice of ['not-a-uuid', `${validNoticeId}\r\nX-Inject: 1`, '']) {
    await assert.rejects(() => sendAPNs(validToken, badNotice, baseConfig), /invalid_notice_id/);
  }

  // 3) Persistent HTTP/2 session reuse and consistent cached JWT across multiple sends.
  let sessionsCreated = 0;
  const seenAuthHeaders: string[] = [];
  const h2 = createServer((request, response) => {
    seenAuthHeaders.push(String(request.headers.authorization ?? ''));
    response.writeHead(200).end('{}');
  });
  h2.on('session', () => { sessionsCreated++; });
  await new Promise<void>(resolve => h2.listen(0, '127.0.0.1', resolve));
  const address = h2.address(); assert.ok(address && typeof address !== 'string');
  const localConfig = { ...baseConfig, endpoint: `http://127.0.0.1:${address.port}` };
  try {
    clearAPNsCaches();
    const r1 = await sendAPNs(validToken, id(), localConfig);
    const r2 = await sendAPNs(validToken, id(), localConfig);
    assert.deepEqual(r1, { status: 200, reason: null });
    assert.deepEqual(r2, { status: 200, reason: null });
    assert.equal(sessionsCreated, 1, 'Multiple pushes to the same host must reuse one HTTP/2 session');
    assert.equal(seenAuthHeaders.length, 2);
    assert.equal(seenAuthHeaders[0], seenAuthHeaders[1], 'Multiple pushes within 45 minutes must reuse the cached JWT');

    // 4) Concurrent deliver() calls for the same noticeId are serialized/deduplicated.
    const db = new Ledger(), notifier = new Notifications(db);
    try {
      const noticeId = id();
      db.put('device', 'phone', 0, { revoked: false });
      db.put('inbox', noticeId, 0, { state: 'pending' });
      notifier.register('phone', validToken, localConfig.topic, 'sandbox');
      let transportCalls = 0;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const slowTransport = async () => { transportCalls++; await gate; return { status: 200, reason: null }; };
      const first = notifier.deliver(noticeId, localConfig, slowTransport);
      const second = notifier.deliver(noticeId, localConfig, slowTransport);
      release();
      await Promise.all([first, second]);
      assert.equal(transportCalls, 1, 'Overlapping deliver() calls for the same notice must not duplicate pushes');
    } finally { db.close(); }
  } finally {
    clearAPNsCaches();
    await new Promise<void>(resolve => h2.close(() => resolve()));
  }
});
