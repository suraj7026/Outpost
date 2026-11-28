import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import { httpRequestSigningPayload } from '../environment/contracts.js';
import { Coordinator, publicKinds } from '../gateway/coordinator.js';
import { httpServer } from '../gateway/http.js';
import { BrowserEgressProxy } from './ssrf-proxy.js';
import { BrowserWorker } from './worker.js';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

test('a real task browser survives viewer disconnect, completes a private sign-in on the same tab, and resumes agent observations', { timeout: 15_000 }, async () => {
  const root = mkdtempSync(tmpdir() + '/outpost-browser-flow-');
  const fixture = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(request.url === '/second' ? '<title>Second tab</title><p>Second page</p>' : `
      <title>Sign in</title>
      <form onsubmit="event.preventDefault(); document.cookie = 'signed_in=yes; path=/'; statusLine.textContent = 'Signed in';">
        <label>Passcode <input type="password" autocomplete="one-time-code"></label>
        <button>Continue</button>
      </form>
      <p id="statusLine">Waiting for sign-in</p>`);
  });
  const fixturePort = await listen(fixture);
  const proxy = await BrowserEgressProxy.start({
    resolver: async () => ['93.184.216.34'],
    dialTarget: () => ({ host: '127.0.0.1', port: fixturePort }),
  });
  const worker = new BrowserWorker();
  const db = new Ledger();
  const coordinator = new Coordinator(db, root, {
    browser: { createDriver: options => worker.create({ ...options, proxyServer: proxy.proxyUrl }) },
  });
  const server = httpServer(coordinator, 'fixture-secret'.repeat(4));
  const port = await listen(server);
  const sessions = coordinator.browsers!, control = coordinator.browserControl!;
  const task = coordinator.tasks.create(id(), { goal: 'Unattended Chromium followed by sign-in', profile: 'browser', mode: 'full_control' });
  const sockets = new Set<WebSocket>();

  const device = (name: string) => {
    const keys = generateKeyPairSync('ed25519');
    const deviceId = id();
    coordinator.devices.pair(deviceId, name, keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'));
    return async (path: string, type: string, payload: Record<string, unknown>) => {
      const bytes = Buffer.from(JSON.stringify({
        protocolVersion: 2, environmentId: coordinator.environment.environmentId, deviceId, issuedAt: Date.now(), type, payload,
      }));
      return fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', body: bytes,
        headers: { 'x-outpost-signature': sign(null, httpRequestSigningPayload('POST', path, bytes), keys.privateKey).toString('base64') },
      });
    };
  };
  const owner = device('Owner');
  const observer = device('Observer');
  const request = (payload: Record<string, unknown>) => owner('/v2/browser', 'browser', {
    taskId: task.id, epoch: control.epoch, requestId: id(), ...payload,
  });
  const watch = async (sessionId: string, tabId: string) => {
    const ticketRes = await request({ type: 'stream_ticket', sessionId, tabId });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json() as { ticket: string };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v2/browser/stream?ticket=${ticket}`);
    sockets.add(ws);
    ws.once('close', () => sockets.delete(ws));
    return {
      ws,
      frame: await new Promise<{ sessionId: string; tabId: string; frameId: string }>((resolve, reject) => {
        ws.once('error', reject);
        ws.on('message', (bytes, binary) => {
          if (!binary || !Buffer.isBuffer(bytes)) return;
          const length = bytes.readUInt32BE();
          assert.equal(bytes.readUInt16BE(4 + length), 0xffd8);
          resolve(JSON.parse(bytes.subarray(4, 4 + length).toString()));
        });
      }),
    };
  };

  try {
    // Agent-side tools start and use Chromium before a desktop stream exists.
    const signal = new AbortController().signal;
    const login = await sessions.open(task.id, 'http://fixture.example/login', signal);
    const first = login.tabs[0]!;
    const second = await sessions.execute(task.id, 'direct', 'Open second tab', signal,
      session => sessions.act(session, login.observation, { action: 'new_tab', url: 'http://fixture.example/second' }));
    await sessions.execute(task.id, 'direct', 'Back to sign-in', signal,
      session => sessions.act(session, second.observation, { action: 'switch_tab', tabId: first.tabId }));
    const sessionId = sessions.sessionId(task.id)!;
    const viewport = await watch(sessionId, first.tabId);
    assert.equal(viewport.frame.tabId, first.tabId);
    viewport.ws.terminate();
    assert.equal(sessions.sessionId(task.id), sessionId);

    const take = await request({ type: 'take', tabId: first.tabId });
    assert.equal(take.status, 200);
    const lease = await take.json() as { leaseId: string; state: string };
    assert.equal(lease.state, 'human');
    const claimedView = await watch(sessionId, first.tabId);
    const otherStatus = await observer('/v2/query', 'browser.frame', { taskId: task.id });
    assert.deepEqual((await otherStatus.json() as { tabs: unknown[] }).tabs, []);
    const input = async (action: Record<string, unknown>) => {
      const response = await request({
        type: 'input', leaseId: lease.leaseId, sessionId, tabId: first.tabId, frameId: claimedView.frame.frameId, input: action,
      });
      assert.equal(response.status, 200, await response.text());
    };
    const field = login.elements.find(element => element.label === 'Passcode')!;
    await input({ action: 'click', x: field.xNorm, y: field.yNorm });
    await input({ action: 'text', text: 'synthetic-browser-secret' });
    await input({ action: 'key', key: 'Enter' });
    const release = await request({ type: 'release', leaseId: lease.leaseId });
    assert.equal(release.status, 200);
    const after = await sessions.execute(task.id, 'direct', 'Observe completion', signal, session => sessions.observe(session));
    assert.match(after.text, /Signed in/);
    assert.ok(after.tabs.some(tab => tab.tabId === first.tabId && tab.active));
    assert.equal(JSON.stringify(after).includes('synthetic-browser-secret'), false);
    assert.equal(JSON.stringify(db.snapshot(publicKinds)).includes('synthetic-browser-secret'), false);
    assert.ok((await sessions.exportCookies(task.id)).some(cookie => cookie.name === 'signed_in'));
    await delay(50);
  } finally {
    for (const socket of sockets) socket.terminate();
    await coordinator.close();
    await worker.close();
    await proxy.close();
    await Promise.all([server, fixture].map(item => new Promise<void>(resolve => item.close(() => resolve()))));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
