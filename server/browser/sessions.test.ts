import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import type { Json } from '../core/contracts.js';
import { httpRequestSigningPayload } from '../environment/contracts.js';
import { Coordinator } from '../gateway/coordinator.js';
import { httpServer } from '../gateway/http.js';
import { BrowserAction, BrowserSessions } from './sessions.js';
import { createMockDriverFactory, MockBrowserDriver } from './mock-driver.js';
import type { BrowserLaunchOptions } from './engine.js';

const signal = () => new AbortController().signal;

test('direct tools, model-agnostic coordinates/refs, ephemeral vision, and signed viewer work on chromium-headless', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-chromium-headless-')), db = new Ledger();
  const mock = createMockDriverFactory();
  const coordinator = new Coordinator(db, root, { browser: { createDriver: mock.createDriver } });
  const server = httpServer(coordinator, 'fixture-token'.repeat(4));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const task = coordinator.tasks.create(id(), { goal: 'Exercise headless Chromium browser', profile: 'browser', mode: 'full_control' });
  const gate = coordinator.gate(task.id);
  const dispatch = async (tool: string, args: Record<string, Json> = {}): Promise<Record<string, Json>> => {
    const proposed = await gate.propose(task.id, tool, args);
    const observed = await gate.dispatch(proposed.id);
    assert.equal(observed.data.state, 'succeeded', JSON.stringify(observed.data.result));
    const value = observed.data.result;
    assert.ok(value && typeof value === 'object' && !Array.isArray(value));
    return value;
  };
  try {
    assert.deepEqual(
      gate.catalogue().map(tool => tool.name).filter(name => name.startsWith('browser.')).sort(),
      ['browser.act', 'browser.capture', 'browser.close', 'browser.observe', 'browser.open', 'browser.request_human'],
    );
    assert.equal(coordinator.runtimeStatus().browserEngine, 'chromium-headless');
    assert.equal(coordinator.runtimeStatus().browserPageStream, true);

    const opened = await dispatch('browser.open', { url: 'https://example.com' });
    assert.equal(db.need('browser', task.id).data.visible, false);
    assert.equal(db.need('browser', task.id).data.showNonce, 0);
    assert.equal(opened.title, 'Browser fixture');
    assert.equal(opened.hasScreenshot, true);
    // Vision bytes are held ephemerally, never stored in ledger JSON
    assert.equal('imageBase64' in opened, false);
    const vision = coordinator.browsers!.consumeVision(task.id, Number(opened.observation));
    assert.ok(vision && vision.data.length > 10);
    assert.equal(coordinator.browsers!.consumeVision(task.id, Number(opened.observation)), null);

    // Click via clickable ref
    const clicked = await dispatch('browser.act', { observation: opened.observation!, input: { action: 'click', ref: '2' } });
    assert.equal(clicked.text, 'Clicked');

    // Click via 0..1000 normalized coordinates (model-agnostic fallback for canvas/unindexed elements)
    const coordClick = await dispatch('browser.act', { observation: clicked.observation!, input: { action: 'click', x: 500, y: 320 } });
    assert.equal(coordClick.text, 'Clicked');

    // Reusing an expired observation fails closed
    const stale = await gate.propose(task.id, 'browser.act', { observation: opened.observation!, input: { action: 'click', ref: '2' } });
    assert.equal((await gate.dispatch(stale.id)).data.state, 'unknown');

    const capture = await dispatch('browser.capture');
    assert.ok(Array.isArray(capture.artifactIds) && capture.artifactIds.length === 1);

    const revealed = await dispatch('browser.observe', { show: true });
    assert.equal(revealed.url, coordClick.url);
    assert.equal(db.need('browser', task.id).data.visible, true);
    assert.equal(db.need('browser', task.id).data.showNonce, 1);
    await dispatch('browser.observe');
    assert.equal(db.need('browser', task.id).data.showNonce, 1);

    // The challenge only exposes a handoff indicator to the agent.
    const challenge = await dispatch('browser.open', { url: 'https://www.google.com/sorry/index' });
    assert.equal(challenge.humanAction, 'captcha');
    assert.equal(challenge.hasScreenshot, false);
    assert.deepEqual(challenge.elements, []);
    assert.equal(coordinator.browsers!.consumeVision(task.id, Number(challenge.observation)), null);
    assert.equal(db.need('task', task.id).data.state, 'paused');
    assert.equal(db.list('inbox').filter(item => item.data.category === 'browser_human_needed').length, 1);

    // Pausing prevents further agent actions, and another request does not extend the wait.
    await assert.rejects(gate.propose(task.id, 'browser.request_human', { reason: 'Google Search still needs verification' }), /task_not_dispatchable/);
    assert.equal(coordinator.browsers!.awaitHuman(task.id), false);
    assert.equal(db.list('inbox').filter(item => item.data.category === 'browser_human_needed').length, 1);

    // Signed frame endpoint still works while paused and never writes frames to ledger
    const keys = generateKeyPairSync('ed25519'), deviceId = id();
    coordinator.devices.pair(deviceId, 'Viewer', keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'));
    const bytes = Buffer.from(JSON.stringify({ deviceId, issuedAt: Date.now(), type: 'browser.frame', payload: { taskId: task.id } }));
    const sig = sign(null, httpRequestSigningPayload('POST', '/v1/query', bytes), keys.privateKey).toString('base64');
    const before = db.cursor();
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/query`, { method: 'POST', body: bytes, headers: { 'x-outpost-signature': sig } });
    assert.equal(res.status, 200);
    const frame = await res.json() as { frame?: string; sessionId: string; tabs: { tabId: string }[]; session: { engine: string } };
    assert.equal(frame.session.engine, 'chromium-headless');
    assert.equal(frame.frame, undefined);
    assert.ok(frame.sessionId && frame.tabs[0]?.tabId);
    assert.equal(db.cursor(), before);

    // Agent browser.close is rejected while a human takeover lease is held (Tier 1 §7)
    coordinator.browsers!.reserve(task.id);
    const pausedTask = db.need('task', task.id);
    db.put('task', task.id, pausedTask.revision, { ...pausedTask.data, state: 'running', blocker: null });
    const blockedClose = await gate.propose(task.id, 'browser.close', {});
    const closeOutcome = await gate.dispatch(blockedClose.id);
    assert.notEqual(closeOutcome.data.state, 'succeeded');
    assert.match(JSON.stringify(closeOutcome.data.result), /browser_human_control_active|Cannot close/);
    assert.equal(coordinator.browsers!.isOpen(task.id), true);

    // After release, browser.close succeeds cleanly
    coordinator.browsers!.release(task.id);
    await dispatch('browser.close');
    assert.equal((await coordinator.browsers!.viewStatus(task.id)).sessionId, null);
    assert.equal(db.need('browser', task.id).data.visible, false);

    const blank = await dispatch('browser.observe', { show: true });
    assert.equal(blank.url, 'about:blank');
    assert.equal(blank.width, 768);
    assert.equal(blank.height, 1024);
    assert.equal(db.need('browser', task.id).data.showNonce, 2);
    const visiblePage = await dispatch('browser.open', { url: 'https://example.org/', show: true, size: 'fullscreen' });
    assert.equal(visiblePage.url, 'https://example.org/');
    assert.equal(visiblePage.width, 1280);
    assert.equal(visiblePage.height, 720);
    assert.equal(db.need('browser', task.id).data.showNonce, 3);
    assert.equal(db.need('browser', task.id).data.layout, 'fullscreen');
    assert.equal(db.need('browser', task.id).data.layoutNonce, 1);
    const verticalAct = await dispatch('browser.act', { observation: visiblePage.observation!, input: { action: 'resize', size: 'vertical' } });
    assert.equal(verticalAct.width, 768);
    assert.equal(verticalAct.height, 1024);
    assert.equal(db.need('browser', task.id).data.layout, 'vertical');
    assert.equal(db.need('browser', task.id).data.layoutNonce, 2);
    const fullObserve = await dispatch('browser.observe', { size: 'fullscreen' });
    assert.equal(fullObserve.width, 1280);
    assert.equal(fullObserve.height, 720);
    assert.equal(db.need('browser', task.id).data.layout, 'fullscreen');
    assert.equal(db.need('browser', task.id).data.layoutNonce, 3);
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Chrome profiles are isolated under profileRoot/ephemeral/<taskId> (mode 0700), cleaned on stop() and startup, and never placed in workspaces', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-chrome-profiles-')), db = new Ledger();
  const profileRoot = join(root, 'chrome-profiles');
  const primaryDir = join(profileRoot, 'primary');
  mkdirSync(join(primaryDir, 'Default'), { recursive: true, mode: 0o700 });
  writeFileSync(join(primaryDir, 'Default', 'Login Data'), 'owner-secret-password');
  // Seed a stale ephemeral directory to confirm startup sweep cleans it
  const staleDir = join(profileRoot, 'ephemeral', 'stale-crashed-task');
  mkdirSync(staleDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(staleDir, 'Cookies'), 'leftover');

  const mock = createMockDriverFactory();
  const sessions = new BrowserSessions(db, root, { createDriver: mock.createDriver, profileRoot, maxSessions: 4 });
  const agentTask = id(), ownerTask1 = id(), ownerTask2 = id();
  try {
    // Startup sweep removed leftover ephemeral directories
    assert.equal(existsSync(staleDir), false);

    // 1. Default agent task gets a clean ephemeral profile outside workspaces/ and does NOT inherit owner Login Data
    await sessions.open(agentTask, 'https://example.com/agent', signal());
    const agentProfile = mock.launched[0]!.options.profileDir;
    assert.equal(agentProfile, join(profileRoot, 'ephemeral', agentTask));
    assert.equal(agentProfile.includes('workspaces'), false);
    assert.equal(statSync(agentProfile).mode & 0o777, 0o700);
    assert.equal(existsSync(join(agentProfile, 'Default', 'Login Data')), false);

    // 2. Explicit owner open uses primary profile for first owner task, and clones into profileRoot/ephemeral/<taskId> for second concurrent owner task
    await sessions.openForHuman(ownerTask1, 'https://example.com/owner1');
    assert.equal(mock.launched[1]!.options.profileDir, primaryDir);

    const cookie = { name: 'session', value: 'test-session', domain: 'example.com', path: '/' };
    await sessions.importCookies(ownerTask1, [cookie]);
    await sessions.openForHuman(ownerTask2, 'https://example.com/owner2');
    assert.deepEqual(await sessions.exportCookies(ownerTask2), [cookie]);
    const clonedProfile = mock.launched[2]!.options.profileDir;
    assert.equal(clonedProfile, join(profileRoot, 'ephemeral', ownerTask2));
    assert.equal(clonedProfile.includes('workspaces'), false);
    assert.equal(statSync(clonedProfile).mode & 0o777, 0o700);
    assert.equal(existsSync(join(clonedProfile, 'Default', 'Login Data')), false);

    // 3. stop() deletes ephemeral & cloned profiles while preserving primary
    await sessions.stop(agentTask);
    assert.equal(existsSync(agentProfile), false);

    await sessions.stop(ownerTask2);
    assert.equal(existsSync(clonedProfile), false);

    await sessions.stop(ownerTask1);
    assert.equal(existsSync(primaryDir), true);
  } finally {
    await sessions.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('parallel browser actions are blocked, concurrent openForHuman respects maxSessions with no double-spawn, and mutations serialize', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-chrome-concurrency-')), db = new Ledger();
  let launches = 0;
  let concurrentRpcOps = 0;
  let maxConcurrentRpcOps = 0;

  const createSlowDriver = async (options: BrowserLaunchOptions) => {
    launches++;
    await delay(40);
    const driver = new MockBrowserDriver(options);
    const origResize = driver.resize.bind(driver);
    driver.resize = async (w, h) => {
      concurrentRpcOps++;
      maxConcurrentRpcOps = Math.max(maxConcurrentRpcOps, concurrentRpcOps);
      await delay(20);
      concurrentRpcOps--;
      return origResize(w, h);
    };
    const origExport = driver.exportCookies.bind(driver);
    driver.exportCookies = async () => {
      concurrentRpcOps++;
      maxConcurrentRpcOps = Math.max(maxConcurrentRpcOps, concurrentRpcOps);
      await delay(20);
      concurrentRpcOps--;
      return origExport();
    };
    const origImport = driver.importCookies.bind(driver);
    driver.importCookies = async cookies => {
      concurrentRpcOps++;
      maxConcurrentRpcOps = Math.max(maxConcurrentRpcOps, concurrentRpcOps);
      await delay(20);
      concurrentRpcOps--;
      return origImport(cookies);
    };
    return driver;
  };

  const sessions = new BrowserSessions(db, root, { createDriver: createSlowDriver, maxSessions: 2 });
  const task1 = id(), task2 = id(), task3 = id(), abort = new AbortController();
  try {
    // Two simultaneous openForHuman calls on the SAME task must NOT double-spawn
    await Promise.all([
      sessions.openForHuman(task1, 'https://example.com/one'),
      sessions.openForHuman(task1, 'https://example.com/one'),
    ]);
    assert.equal(launches, 1, 'Simultaneous openForHuman on same task must only spawn one driver');

    // Concurrent openForHuman for task2 & task3 with maxSessions=2 must allow task2 and reject task3 with browser_capacity
    const results = await Promise.allSettled([
      sessions.openForHuman(task2, 'https://example.com/two'),
      sessions.openForHuman(task3, 'https://example.com/three'),
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter(r => r.status === 'rejected').length, 1);
    assert.equal(launches, 2, 'maxSessions must not be exceeded during concurrent in-flight launches');

    // Concurrent resize + cookiesExport + cookiesImport on the same session must serialize via per-session mutex
    await Promise.all([
      sessions.resize(task1, 1000, 700),
      sessions.exportCookies(task1),
      sessions.importCookies(task1, [{ name: 'a', value: 'b' }]),
    ]);
    assert.equal(maxConcurrentRpcOps, 1, 'Session mutations must serialize cleanly without overlapping');

    // Parallel action while one is already executing fails with parallel_browser_action_blocked
    let attached!: () => void;
    const ready = new Promise<void>(resolve => { attached = resolve; });
    const running = sessions.execute(task1, 'direct', 'Slow click', abort.signal, async (_, ownedSignal) => {
      attached();
      await new Promise<void>(resolve => ownedSignal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const outcome = assert.rejects(running);
    await ready;
    await assert.rejects(
      sessions.execute(task1, 'direct', 'Parallel click', signal(), session => sessions.observe(session)),
      { code: 'parallel_browser_action_blocked' },
    );
    abort.abort();
    await outcome;
  } finally {
    await sessions.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('BrowserAction enforces strict safe key allowlist and URL length / SSRF caps', () => {
  assert.equal(BrowserAction.safeParse({ action: 'press', key: 'Enter' }).success, true);
  assert.equal(BrowserAction.safeParse({ action: 'press', key: 'ControlOrMeta+A' }).success, true);
  for (const disallowed of ['ControlOrMeta+L', 'F12', 'Control+Shift+I', 'Control+Shift+J', 'Control+Shift+C', 'Control+O', 'Control+S', 'Alt+F4', '-flag']) {
    assert.equal(BrowserAction.safeParse({ action: 'press', key: disallowed }).success, false, `Key ${disallowed} must be rejected`);
  }
  assert.equal(BrowserAction.safeParse({ action: 'navigate', url: 'https://example.com/' + 'x'.repeat(4100) }).success, false);
  assert.equal(BrowserAction.safeParse({ action: 'new_tab', url: 'https://example.com/' + 'x'.repeat(4100) }).success, false);
});
