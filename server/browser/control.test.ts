import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import { httpRequestSigningPayload } from '../environment/contracts.js';
import { Coordinator, publicKinds } from '../gateway/coordinator.js';
import { httpServer } from '../gateway/http.js';
import { BrowserSessions } from './sessions.js';
import { BrowserControl } from './control.js';
import { createMockDriverFactory } from './mock-driver.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await delay(10);
  assert.ok(check(), 'State transition did not settle');
}
const signal = () => new AbortController().signal;

test('owner can open remote Chrome on demand, obtain a single-use browser stream ticket, fence Pi, and transfer cookies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-takeover-')), db = new Ledger();
  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, { browser: { createDriver: mock.createDriver } });
  const sessions = coordinator.browsers!, control = coordinator.browserControl!;
  const server = httpServer(coordinator, 'fixture'.repeat(8));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const devices = [0, 1].map(index => {
    const keys = generateKeyPairSync('ed25519'), deviceId = id();
    coordinator.devices.pair(deviceId, `Fixture ${index}`, keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'));
    return { keys, deviceId };
  });
  const task = coordinator.tasks.create(id(), { goal: 'On-demand browser', profile: 'browser', mode: 'full_control' });
  const request = async (payload: Record<string, unknown>, owner = 0, options: { unsigned?: boolean; environmentId?: string; issuedAt?: number } = {}) => {
    const device = devices[owner]!;
    const body = Buffer.from(JSON.stringify({
      protocolVersion: 2,
      environmentId: options.environmentId ?? coordinator.environment.environmentId,
      deviceId: device.deviceId,
      issuedAt: options.issuedAt ?? Date.now(),
      type: 'browser',
      payload: { taskId: task.id, requestId: id(), epoch: control.epoch, ...payload },
    }));
    const path = '/v2/browser';
    return fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      body,
      headers: { 'x-outpost-signature': options.unsigned ? 'invalid' : sign(null, httpRequestSigningPayload('POST', path, body), device.keys.privateKey).toString('base64') },
    });
  };
  try {
    // Owner opens Chrome directly without prompting Pi first
    const opened = await request({ type: 'open', url: 'https://www.google.com' });
    assert.equal(opened.status, 200);
    const lease = await opened.json() as { state: string; leaseId: string; sessionId: string; opened: boolean };
    assert.equal(lease.opened, true);
    assert.equal(lease.state, 'human');
    assert.equal(control.canInput(task.id, devices[0]!.deviceId), true);
    assert.equal(control.canInput(task.id, devices[1]!.deviceId), false);

    const { sessionId } = lease;
    assert.notEqual((await request({ type: 'stream_ticket', sessionId }, 1)).status, 200);
    const ticketRes = await request({ type: 'stream_ticket', sessionId });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json() as { ticket: string };
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v2/browser/stream?ticket=${ticket}`);
    let frame: { frameId: string; tabId: string; sessionId: string };
    try {
      frame = await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.on('message', (message, binary) => {
          if (!binary || !Buffer.isBuffer(message)) return;
          const headerSize = message.readUInt32BE(0);
          resolve(JSON.parse(message.subarray(4, 4 + headerSize).toString('utf8')));
        });
      });
      assert.equal(frame.sessionId, sessionId);
      assert.throws(() => control.consumeStreamTicket(ticket), /invalid_browser_stream_ticket/);
      const click = { type: 'input', leaseId: lease.leaseId, sessionId, tabId: frame.tabId, frameId: frame.frameId, input: { action: 'click', x: 500, y: 500 } };
      assert.notEqual((await request({ ...click, frameId: id() })).status, 200);
      assert.equal((await request(click)).status, 200);
    } finally {
      ws.terminate();
    }

    // Cookie import/export over passive CDP while lease is held
    const imported = await request({
      type: 'cookies_import',
      leaseId: lease.leaseId,
      cookies: [{ name: 'session', value: 'signed-in', domain: '.google.com', path: '/' }],
    });
    assert.equal(imported.status, 200);
    const exported = await request({ type: 'cookies_export', leaseId: lease.leaseId });
    assert.equal(exported.status, 200);
    const { cookies } = await exported.json() as { cookies: { name: string; value: string }[] };
    assert.equal(cookies[0]?.value, 'signed-in');

    // Secret text input never enters durable ledger or events
    const secret = 'synthetic-private-input-41284';
    const input = { type: 'input', requestId: id(), leaseId: lease.leaseId, sessionId, tabId: frame.tabId, input: { action: 'text', text: secret } };
    const issuedAt = Date.now();
    assert.equal((await request(input, 0, { issuedAt })).status, 200);
    assert.notEqual((await request(input, 0, { issuedAt })).status, 200, 'Replaying signed input must be rejected');
    assert.equal(JSON.stringify(db.snapshot(publicKinds)).includes(secret), false);
    assert.equal(JSON.stringify(db.events(0, 200)).includes(secret), false);

    // Release control flips server-side browser input gate back to view-only
    assert.equal((await request({ type: 'release', leaseId: lease.leaseId })).status, 200);
    await until(() => control.status(task.id)?.state === 'released');
    assert.equal(control.canInput(task.id, devices[0]!.deviceId), false);

    // Viewing device can still resize the browser to span its visible pane without holding takeover control
    const watchResize = await request({ type: 'resize', sessionId, layout: 'vertical', width: 940, height: 914 });
    assert.equal(watchResize.status, 200);
    const watchResized = await watchResize.json() as { width: number; height: number };
    assert.equal(watchResized.width, 940);
    assert.equal(watchResized.height, 914);

    // Subsequent Pi browser.open with show:true reuses the remembered client viewport instead of a fixed aspect ratio
    await sessions.stop(task.id);
    const reopened = await sessions.open(task.id, 'https://example.com/remembered', signal(), { show: true });
    assert.equal(reopened.width, 940);
    assert.equal(reopened.height, 914);
    const reopenedSessionId = sessions.sessionId(task.id)!;

    // Stream a frame while watching Pi, then click Take control and act immediately on that visible frame
    const watchTicketRes = await request({ type: 'stream_ticket', sessionId: reopenedSessionId });
    assert.equal(watchTicketRes.status, 200);
    const { ticket: watchTicket } = await watchTicketRes.json() as { ticket: string };
    const watchWs = new WebSocket(`ws://127.0.0.1:${address.port}/v2/browser/stream?ticket=${watchTicket}`);
    try {
      const watchedFrame = await new Promise<{ frameId: string; tabId: string; sessionId: string }>((resolve, reject) => {
        watchWs.once('error', reject);
        watchWs.on('message', (message, binary) => {
          if (!binary || !Buffer.isBuffer(message)) return;
          const headerSize = message.readUInt32BE(0);
          resolve(JSON.parse(message.subarray(4, 4 + headerSize).toString('utf8')));
        });
      });
      // Take control while watching; existing visible frame must remain valid for immediate mouse move / click
      const retaken = await request({ type: 'take' });
      assert.equal(retaken.status, 200);
      const retakenLease = await retaken.json() as { leaseId: string };
      const immediateClick = await request({
        type: 'input',
        leaseId: retakenLease.leaseId,
        sessionId: reopenedSessionId,
        tabId: watchedFrame.tabId,
        frameId: watchedFrame.frameId,
        input: { action: 'click', x: 500, y: 500 },
      });
      assert.equal(immediateClick.status, 200);

      // While device 0 holds control, device 1 cannot resize it
      assert.notEqual((await request({ type: 'resize', sessionId: reopenedSessionId, width: 900, height: 900 }, 1)).status, 200);
      assert.equal((await request({ type: 'release', leaseId: retakenLease.leaseId })).status, 200);
      await until(() => control.status(task.id)?.state === 'released');
    } finally {
      watchWs.terminate();
    }

    // Owner can also close the browser directly
    assert.equal((await request({ type: 'close' })).status, 200);
    assert.equal(sessions.isOpen(task.id), false);
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hand back & continue atomically resumes paused task with handoff prompt, resize queues while busy, and steer wakes paused tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-handoff-')), db = new Ledger();
  const mock = createMockDriverFactory();
  const startedPrompts: string[] = [];
  const runTasks = new Map<string, string>();
  const fakeWorker = {
    request: async (msg: { type: string; prompt?: string; runId?: string; taskId?: string; model?: unknown }) => {
      if (msg.type === 'run.start') {
        startedPrompts.push(String(msg.prompt ?? ''));
        if (msg.runId && msg.taskId) runTasks.set(msg.runId, msg.taskId);
        return { runId: msg.runId };
      }
      if (msg.type === 'run.poll') {
        return {
          runId: msg.runId,
          taskId: msg.runId ? runTasks.get(msg.runId) : msg.taskId,
          state: 'finished',
          settled: true,
          needsAttention: false,
          session: { id: 'sess-1', file: 'sess-1.jsonl' },
          model: { providerId: 'outpost-ollama', modelId: 'fixture' },
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
        };
      }
      if (msg.type === 'run.abort') return { state: 'cancelled' };
      return {};
    },
  };
  const coordinator = new Coordinator(db, root, {
    browser: { createDriver: mock.createDriver },
    worker: fakeWorker as never,
    inference: { baseUrl: 'http://127.0.0.1:11434', model: 'fixture', contextWindow: 8192, maxTokens: 1024, vision: false },
  });
  const deviceId = id();
  const keys = generateKeyPairSync('ed25519');
  coordinator.devices.pair(deviceId, 'Mac', keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'));
  const task = coordinator.tasks.create(id(), { goal: 'Find route on Google Maps', profile: 'browser', mode: 'full_control' });
  // Simulate an already-established Pi session so resume uses handoff prompt rather than original goal.
  db.put('pi_session', task.id, 0, { file: 'sess-1.jsonl', sessionId: 'sess-1', adapterVersion: 2 });
  const control = coordinator.browserControl!;
  try {
    // Open with custom Split pane dimensions -> Chrome launches at exact pane size
    const opened = await control.request(deviceId, {
      type: 'open',
      taskId: task.id,
      requestId: id(),
      epoch: control.epoch,
      url: 'https://www.google.com/maps',
      width: 740,
      height: 860,
    });
    assert.ok('leaseId' in opened && 'sessionId' in opened && opened.sessionId);
    assert.equal(opened.state, 'human');
    assert.ok(opened.serverNow > 0);
    assert.equal(mock.launched[0]!.driver.info.width, 740);
    assert.equal(mock.launched[0]!.driver.info.height, 860);

    // Resize dynamically to Full window size
    const resized = await control.request(deviceId, {
      type: 'resize',
      taskId: task.id,
      requestId: id(),
      epoch: control.epoch,
      sessionId: opened.sessionId,
      leaseId: opened.leaseId,
      width: 1400,
      height: 880,
    }) as { width: number; height: number; queued: boolean };
    assert.equal(resized.width, 1400);
    assert.equal(resized.height, 880);
    assert.equal(resized.queued, false);

    // Lightweight includeImage=false status poll returns serverNow + dimensions without JPEG payload
    const statusFrame = await coordinator.query('browser.frame', { taskId: task.id, includeImage: false }) as {
      sessionId: string; width: number; height: number; serverNow: number; frame?: string;
    };
    assert.equal(statusFrame.sessionId, opened.sessionId);
    assert.equal(statusFrame.width, 1400);
    assert.equal(statusFrame.height, 880);
    assert.ok(statusFrame.serverNow > 0);
    assert.equal(statusFrame.frame, undefined);

    const ownerRequest = (payload: Record<string, unknown>) => control.request(deviceId, {
      taskId: task.id, requestId: id(), epoch: control.epoch, leaseId: opened.leaseId, ...payload,
    });
    const tabId = (await coordinator.browsers!.viewStatus(task.id)).tabs.find(tab => tab.active)!.tabId;
    const navigate = (url: string) => ownerRequest({
      type: 'input', sessionId: opened.sessionId, tabId, input: { action: 'navigate', url },
    });
    await navigate('https://www.google.com/sorry/index?continue=https%3A%2F%2Fwww.google.com%2Fsearch');
    const instruction = { text: 'Continue using the open Maps tab', modelRef: { providerId: 'outpost-ollama', modelId: 'fixture' } };
    for (const resume of [true, false]) {
      const blocked = await ownerRequest({ type: 'release', resume });
      assert.ok('blocked' in blocked && 'resumed' in blocked);
      assert.match(String(blocked.blocked), /still asking for human verification/);
      assert.equal(blocked.resumed, false);
    }
    assert.equal(control.canInput(task.id, deviceId), true);
    const blockedSend = await ownerRequest({ type: 'release', resume: true, instruction });
    assert.ok('blocked' in blockedSend);
    assert.equal(db.need('task', task.id).data.state, 'paused');
    assert.equal(startedPrompts.length, 0);
    assert.equal(db.list('message').filter(row => row.data.author === 'owner').length, 1);
    await navigate('https://www.google.com/maps');
    const cleared = await coordinator.browsers!.viewStatus(task.id);
    assert.equal(cleared.sessionId, opened.sessionId);
    assert.equal(cleared.tabs.find(tab => tab.active)?.tabId, tabId);

    // Sending an instruction hands back the tab and schedules one new run in the same browser.
    const released = await control.request(deviceId, {
      type: 'release',
      taskId: task.id,
      requestId: id(),
      epoch: control.epoch,
      leaseId: opened.leaseId,
      resume: true,
      instruction,
    });
    assert.ok('state' in released && 'resumed' in released);
    assert.equal(released.state, 'released');
    assert.equal(released.resumed, true);
    await until(() => startedPrompts.length >= 1);
    assert.match(startedPrompts[0]!, /Continue using the open Maps tab/);
    assert.match(startedPrompts[0]!, /browser\.observe/i);
    assert.notEqual(startedPrompts[0], 'Find route on Google Maps');
    assert.equal(coordinator.browsers!.sessionId(task.id), opened.sessionId);
    assert.equal(db.list('message').filter(row => row.data.author === 'owner' && row.data.text === instruction.text).length, 1);
    assert.equal(db.list('queue_item').length, 0);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM outbox WHERE topic IN ('task.steer', 'queue.steer')").get()?.n, 0);
    await assert.rejects(ownerRequest({ type: 'release', resume: true, instruction }), /invalid_browser_lease/);

    // Wait for the fake worker run to finish cleanly, then pause task -> browser stays open!
    await until(() => db.need('task', task.id).data.state === 'verifying');
    const verifying = db.need('task', task.id);
    coordinator.tasks.control(task.id, verifying.revision, 'pause');
    assert.equal(coordinator.browsers!.isOpen(task.id), true);

    // Simulate tab crash + Reload & continue
    mock.launched[0]!.driver.crashed = true;
    const reloaded = await control.request(deviceId, {
      type: 'reload',
      taskId: task.id,
      requestId: id(),
      epoch: control.epoch,
      resume: true,
    }) as { reloaded: boolean; crashed: boolean; resumed: boolean };
    assert.equal(reloaded.reloaded, true);
    assert.equal(reloaded.crashed, false);
    assert.equal(reloaded.resumed, true);
    await until(() => startedPrompts.length >= 2);
    assert.match(startedPrompts[1]!, /reloaded cleanly/i);

    // Sending a follow-up chat message (task.steer) while task is paused wakes the agent instead of dropping it
    await until(() => db.need('task', task.id).data.state === 'verifying');
    const beforePause = db.need('task', task.id);
    db.put('task', task.id, beforePause.revision, { ...beforePause.data, state: 'paused', blocker: 'Paused by user' });
    const paused = db.need('task', task.id);
    coordinator.tasks.steer(task.id, paused.revision, 'I completed 2FA, go ahead and find the route');
    await coordinator.drain();
    await until(() => startedPrompts.length >= 3);
    assert.match(startedPrompts[2]!, /I completed 2FA, go ahead and find the route/);
    assert.match(startedPrompts[2]!, /browser\.observe/);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('expired pending takeover never grants input or resumes the agent; restart invalidates leases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-lease-')), db = new Ledger();
  const mock = createMockDriverFactory();
  const sessions = new BrowserSessions(db, root, { createDriver: mock.createDriver });
  const taskId = id(), deviceId = id();
  db.put('task', taskId, 0, { state: 'running' });
  db.put('device', deviceId, 0, { revoked: false });
  let paused = false, stopped = false;
  const control = new BrowserControl(db, sessions, () => { paused = true; }, async () => { stopped = true; }, 40);
  let finish!: () => void;
  try {
    await sessions.open(taskId, 'https://example.com', signal());
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const running = sessions.execute(taskId, 'direct', 'Wait', signal(), async () => { await waiting; });
    const taken = await control.request(deviceId, { type: 'take', taskId, requestId: id(), epoch: control.epoch });
    assert.ok('leaseId' in taken);
    await delay(60);
    assert.equal(control.status(taskId)?.state, 'releasing');
    assert.equal(sessions.isHeld(taskId), true);
    assert.equal(paused, true);
    assert.equal(stopped, false);
    finish();
    await running;
    await until(() => control.status(taskId)?.state === 'expired');
    assert.equal(stopped, true);
    await assert.rejects(
      control.request(deviceId, { type: 'renew', taskId, requestId: id(), epoch: control.epoch, leaseId: taken.leaseId }),
      /invalid_browser_lease/,
    );
    const row = db.need('browser_control', taskId);
    db.put('browser_control', taskId, row.revision, { ...row.data, state: 'human' });
    await control.close();
    const restarted = new BrowserControl(db, sessions, () => {}, async () => {});
    try {
      assert.equal(restarted.status(taskId)?.state, 'expired');
      await assert.rejects(
        restarted.request(deviceId, { type: 'take', taskId, requestId: id(), epoch: control.epoch }),
        /browser_request_expired/,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    finish?.();
    await sessions.close();
    await control.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('close_others and close_all clear previous idle/owner-held browsers while protecting browsers held by another device', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-browser-clear-')), db = new Ledger();
  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, { browser: { createDriver: mock.createDriver, maxSessions: 4 } });
  const owner = id(), otherDevice = id();
  db.put('device', owner, 0, { name: 'Mac', publicKey: 'x', revoked: false });
  db.put('device', otherDevice, 0, { name: 'Phone', publicKey: 'y', revoked: false });
  const t1 = coordinator.tasks.create(id(), { goal: 'Chat 1', profile: 'browser' }).id;
  const t2 = coordinator.tasks.create(id(), { goal: 'Chat 2', profile: 'browser' }).id;
  const t3 = coordinator.tasks.create(id(), { goal: 'Chat 3', profile: 'browser' }).id;
  try {
    const control = coordinator.browserControl!;
    // Open 3 browsers: t1 (current), t2 (idle from earlier chat), t3 (held by another device)
    await control.request(owner, { type: 'open', taskId: t1, requestId: id(), epoch: control.epoch, url: 'https://example.com/1' });
    await coordinator.browsers!.open(t2, 'https://example.com/2', signal());
    await control.request(otherDevice, { type: 'open', taskId: t3, requestId: id(), epoch: control.epoch, url: 'https://example.com/3' });

    const frame = await coordinator.query('browser.frame', { taskId: t1, includeImage: false }) as { openBrowserCount: number; otherOpenBrowserCount: number };
    assert.equal(frame.openBrowserCount, 3);
    assert.equal(frame.otherOpenBrowserCount, 2);
    assert.equal(coordinator.runtimeStatus().openBrowsers, 3);

    // close_others from t1 as owner closes idle t2, keeps t1 (current) and t3 (held by otherDevice)
    const cleared = await control.request(owner, { type: 'close_others', taskId: t1, requestId: id(), epoch: control.epoch }) as { closedCount: number; skippedCount: number; remainingCount: number; closedTaskIds: string[] };
    assert.equal(cleared.closedCount, 1);
    assert.deepEqual(cleared.closedTaskIds, [t2]);
    assert.equal(cleared.skippedCount, 1);
    assert.equal(cleared.remainingCount, 2);
    assert.equal(coordinator.browsers!.isOpen(t1), true);
    assert.equal(coordinator.browsers!.isOpen(t2), false);
    assert.equal(coordinator.browsers!.isOpen(t3), true);

    // close_all as owner closes t1 (owned by owner) while still respecting t3 held by otherDevice
    const closedAll = await control.request(owner, { type: 'close_all', requestId: id(), epoch: control.epoch }) as { closedCount: number; skippedCount: number; remainingCount: number };
    assert.equal(closedAll.closedCount, 1);
    assert.equal(closedAll.skippedCount, 1);
    assert.equal(closedAll.remainingCount, 1);
    assert.equal(coordinator.browsers!.isOpen(t1), false);
    assert.equal(coordinator.browsers!.isOpen(t3), true);

    // Once otherDevice calls close_all, t3 closes too and 0 browsers remain in memory
    const finalClear = await control.request(otherDevice, { type: 'close_all', requestId: id(), epoch: control.epoch }) as { closedCount: number; remainingCount: number };
    assert.equal(finalClear.closedCount, 1);
    assert.equal(finalClear.remainingCount, 0);
    assert.equal(coordinator.runtimeStatus().openBrowsers, 0);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
