import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { openInitialTestChat } from '../chat-test-navigation.mjs';

const root = resolve(process.env.OUTPOST_TEST_DIST ?? 'desktop/dist');
assert.ok(existsSync(resolve(root, 'index.html')), 'Build desktop/dist before running from the repository root');

const owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const taskId = 'message-queue-task';
const epoch = Date.parse('2026-11-25T16:00:00Z');
const row = (kind, id, data, version = 1, second = 0) => ({
  kind,
  id,
  data,
  revision: version,
  updatedAt: new Date(epoch + second * 1000).toISOString(),
});

function installTransport({ owner, taskId, initialRecords, models }) {
  const callbacks = new Map();
  let sequence = 0;
  let stream;
  let nextQueueId = 1;
  let nextPosition = 1000;
  let cursor = 1;
  let records = structuredClone(initialRecords);
  const commands = [];

  const registry = {
    version: 1,
    legacyMutationsRetired: false,
    selectedEnvironmentId: owner,
    environments: {
      [owner]: {
        environmentId: owner,
        label: 'Queue fixture',
        activeRoute: 'https://queue.invalid',
        routes: ['https://queue.invalid'],
      },
    },
  };

  window.__queueTest = { commands, pause: () => {
    const task = records.find(record => record.kind === 'task' && record.id === taskId);
    const paused = { ...task, revision: task.revision + 1, data: { ...task.data, state: 'paused' } };
    records = records.map(record => record === task ? paused : record);
    callbacks.get(stream.channel.id)({ index: stream.index++, message: { type: 'records', cursor: ++cursor, records: [paused] } });
  } };
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(fn) { const id = ++sequence; callbacks.set(id, fn); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(wireCommand, args = {}) {
      if (wireCommand === 'plugin:window|set_theme') return;
      if (['set_sidebar_window_controls', 'set_window_blur', 'update_sidebar'].includes(wireCommand)) return;
      if (wireCommand === 'sidebar_pointer_inside') return false;
      if (wireCommand.startsWith('plugin:event|')) return 1;
      if (wireCommand === 'environment_list') return { registry: structuredClone(registry), legacy: { endpoint: null, pending: false } };
      if (wireCommand === 'setup_list') return [];
      if (wireCommand === 'automatic_updates_status' || wireCommand === 'automatic_updates_tick') return { enabled: false, targets: [], activeEnvironmentId: null, servers: [] };
      if (wireCommand === 'server_update_status' || wireCommand === 'server_update_check') {
        return {
          environmentId: args?.environmentId ?? null,
          bundled: { id: 'host-aaaaaaaaaaaaaaaaaaaa', size: 1024, sha256: 'a'.repeat(64) },
          server: { schema: 2, updaterReady: true, currentRelease: 'host-aaaaaaaaaaaaaaaaaaaa', previousRelease: null, state: 'idle', stage: 'Ready', operationId: null, targetRelease: null, startedAt: null, updatedAt: null, finishedAt: null, error: null, logTail: null, releases: [] },
          updateAvailable: false,
        };
      }
      if (wireCommand === 'connection_info') return { endpoint: null, pending: false, nativeSidebar: false };
      if (wireCommand === 'disconnect') return;
      const command = wireCommand.slice('environment_'.length);
      if (command === 'disconnect') { stream?.resolve(); stream = undefined; return; }
      if (command === 'connection_info') return { environmentId: owner, endpoint: 'https://queue.invalid', deviceId: 'synthetic', publicKey: '', pending: false, pendingError: null, nativeSidebar: false };
      if (command === 'query') {
        if (args.kind === 'snapshot') return { protocolVersion: 1, cursor, records: structuredClone(records) };
        if (args.kind === 'runtime') return { controlModes: ['full_control', 'auto'], autoPolicyVersion: 1, configured: true, messageQueue: true, steerAndRestart: true, piManagement: true, model: 'model-a', browserDirect: false, hostAdministration: false };
        if (args.kind === 'events') return { events: [], nextCursor: cursor, hasMore: false };
      }
      if (command === 'agent_request' && args.payload?.type === 'catalogue') {
        return {
          protocolVersion: 1,
          piVersion: 'fixture',
          profilePath: '/synthetic',
          generation: '1',
          providers: [],
          models,
          defaultModel: models[0],
          refreshedAt: Date.now(),
          refreshErrors: [],
          capabilities: { providerPackages: false, callbackRelay: false },
        };
      }
      if (command === 'stream_events') {
        return new Promise(resolve => {
          stream = { channel: args.channel, index: 0, resolve };
          callbacks.get(stream.channel.id)({ index: stream.index++, message: { type: 'snapshot', cursor, records: structuredClone(records), live: [] } });
        });
      }
      if (command === 'send_command') {
        commands.push({ kind: args.kind, id: args.id, revision: args.revision, payload: structuredClone(args.payload) });
        const emit = next => {
          cursor++;
          for (const rec of next) {
            if (rec.deleted) records = records.filter(r => !(r.kind === rec.kind && r.id === rec.id));
            else records = [...records.filter(r => !(r.kind === rec.kind && r.id === rec.id)), rec];
          }
          if (stream) callbacks.get(stream.channel.id)({ index: stream.index++, message: { type: 'records', cursor, records: structuredClone(next) } });
        };
        if (args.kind === 'task.queue.enqueue') {
          const steer = args.payload.delivery === 'steer';
          const item = {
            kind: 'queue_item',
            id: `q-${nextQueueId++}`,
            revision: 1,
            updatedAt: new Date().toISOString(),
            data: {
              taskId,
              text: args.payload.text,
              ...(args.payload.modelRef ? { modelRef: args.payload.modelRef } : {}),
              position: nextPosition,
              state: steer ? 'steering' : 'queued',
              delivery: steer ? 'steer' : 'follow_up',
              createdAt: new Date().toISOString(),
            },
          };
          nextPosition += 1000;
          emit([item]);
          return item;
        }
        if (args.kind === 'task.queue.move') {
          const queued = records.filter(r => r.kind === 'queue_item' && r.data.state === 'queued').sort((a, b) => a.data.position - b.data.position);
          const idx = queued.findIndex(r => r.id === args.id);
          const target = structuredClone(queued[idx]);
          const prev = queued[idx - 1];
          target.revision += 1;
          target.data.position = prev.data.position - 1000;
          emit([target]);
          return target;
        }
        if (args.kind === 'task.queue.update') {
          const prev = records.find(r => r.kind === 'queue_item' && r.id === args.id);
          const next = structuredClone(prev);
          next.revision += 1;
          if (args.payload.text !== undefined) next.data.text = args.payload.text;
          if (args.payload.modelRef !== undefined) next.data.modelRef = args.payload.modelRef;
          emit([next]);
          return next;
        }
        if (args.kind === 'task.queue.steer') {
          const prev = records.find(r => r.kind === 'queue_item' && r.id === args.id);
          const steering = structuredClone(prev);
          steering.revision += 1;
          steering.data.state = 'steering';
          steering.data.delivery = 'steer';
          emit([steering]);
          return steering;
        }
        if (args.kind === 'task.queue.cancel') {
          const prev = records.find(r => r.kind === 'queue_item' && r.id === args.id);
          const del = { kind: 'queue_item', id: prev.id, revision: prev.revision + 1, updatedAt: new Date().toISOString(), data: { deleted: true }, deleted: true };
          emit([del]);
          return del;
        }
        if (args.kind === 'task.queue.clear') {
          const queued = records.filter(r => r.kind === 'queue_item' && r.data.state === 'queued');
          const dels = queued.map(item => ({ kind: 'queue_item', id: item.id, revision: item.revision + 1, updatedAt: new Date().toISOString(), data: { deleted: true }, deleted: true }));
          emit(dels);
          return dels;
        }
        if (args.kind === 'task.resume') {
          const prev = records.find(r => r.kind === 'task' && r.id === args.id);
          const next = structuredClone(prev);
          next.revision += 1;
          next.data.state = 'running';
          if (args.payload?.modelRef) {
            next.data.provider = args.payload.modelRef.providerId;
            next.data.model = args.payload.modelRef.modelId;
          }
          emit([next]);
          return next;
        }
        throw new Error(`Unexpected command ${args.kind}`);
      }
      throw new Error(`Unexpected IPC ${wireCommand}`);
    },
  };
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml' };
const server = createServer((req, res) => {
  const path = resolve(root, new URL(req.url, 'http://fixture').pathname.slice(1) || 'index.html');
  if (req.method !== 'GET' || !path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) return res.writeHead(404).end();
  res.setHeader('content-type', mime[extname(path)] || 'application/octet-stream');
  res.end(readFileSync(path));
});
await new Promise((resolvePromise, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolvePromise); });
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const models = [
    { providerId: 'prov-a', modelId: 'model-a', name: 'GLM 5.3 Flash', reasoning: false },
    { providerId: 'prov-b', modelId: 'model-b', name: 'Claude Sonnet 4', reasoning: false },
  ];
  const initialRecords = [
    row('task', taskId, { goal: 'Active run task', profile: 'code', state: 'running', provider: 'prov-a', model: 'model-a' }, 5),
    row('policy', taskId, { mode: 'full_control' }, 1),
    row('message', 'msg-1', { taskId, author: 'assistant', streaming: true, text: 'Working through build steps…' }, 1, 1),
    row('message', 'msg-final', { taskId, author: 'assistant', text: 'Build completed. Tests remain.' }, 1, 2),
  ];

  await page.addInitScript(installTransport, { owner, taskId, initialRecords, models });
  await page.goto(origin);
  await openInitialTestChat(page);

  const composer = page.getByRole('textbox', { name: 'Message Outpost' });
  await composer.waitFor();

  // 1) Enqueue first message while task is running
  await composer.fill('Run the regression suite');
  await page.getByRole('button', { name: 'Queue message' }).click();
  await page.locator('.composer-queue-row').first().waitFor();

  // 2) Switch model to Claude Sonnet 4 and enqueue a second message
  await page.locator('.model-picker-trigger').click();
  await page.getByText('Claude Sonnet 4', { exact: true }).click();
  await composer.fill('Summarize the diff in STATUS.md');
  await page.getByRole('button', { name: 'Queue for later' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-row').length === 2);

  // Verify visual layout requirements:
  // - No numeric prefixes, no boxed row borders, faint hairline divider between rows
  // - Move-up button lives inside .composer-queue-prompt (left side right after prompt text)
  // - Steer is ENABLED on EVERY row, including the different-model row!
  const layout = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.composer-queue-row')];
    const row1 = rows[0], row2 = rows[1];
    const s1 = getComputedStyle(row1), s2 = getComputedStyle(row2);
    const upInPrompt = row2.querySelector('.composer-queue-prompt .composer-queue-up') !== null;
    const upInActions = row2.querySelector('.composer-queue-actions .composer-queue-up') !== null;
    const steerBtns = rows.map(r => r.querySelector('.composer-queue-steer'));
    return {
      texts: rows.map(r => r.querySelector('.composer-queue-text')?.textContent),
      row1BorderWidth: s1.borderTopWidth,
      row2BorderTopWidth: s2.borderTopWidth,
      row2BorderLeftWidth: s2.borderLeftWidth,
      row2BorderRadius: s2.borderRadius,
      upInPrompt,
      upInActions,
      steerEnabled: steerBtns.map(btn => btn && !btn.disabled),
    };
  });
  assert.deepEqual(layout.texts, ['Run the regression suite', 'Summarize the diff in STATUS.md']);
  assert.equal(layout.row1BorderWidth, '0px', 'First row has no top border box');
  assert.equal(layout.row2BorderTopWidth, '1px', 'Subsequent rows separated by faint 1px hairline');
  assert.equal(layout.row2BorderLeftWidth, '0px', 'Rows span full width with no side borders');
  assert.equal(layout.row2BorderRadius, '0px', 'Rows have no inner card border radius');
  assert.equal(layout.upInPrompt, true, 'Move-up arrow sits right after the prompt on the left side');
  assert.equal(layout.upInActions, false, 'Move-up arrow is not on the right actions side');
  assert.deepEqual(layout.steerEnabled, [true, true], 'Steer is enabled on every queued row regardless of model');

  // 3) Move second row up via the inline up arrow
  await page.locator('.composer-queue-row').nth(1).locator('.composer-queue-up').click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-text')[0]?.textContent === 'Summarize the diff in STATUS.md');

  // 4) Edit first row -> verify bare unboxed inline edit notice (no background, no border, no #1)
  await page.locator('.composer-queue-row').first().getByRole('button', { name: 'Edit queued message' }).click();
  const editNotice = page.locator('.composer-queue-editing');
  await editNotice.waitFor();
  const editStyles = await editNotice.evaluate(node => {
    const s = getComputedStyle(node);
    return {
      text: node.textContent,
      bg: s.backgroundColor,
      borderWidth: s.borderTopWidth,
    };
  });
  assert.equal(editStyles.text?.includes('#'), false, 'Edit notice has no item number');
  assert.equal(editStyles.bg, 'rgba(0, 0, 0, 0)', 'Edit notice has no background box');
  assert.equal(editStyles.borderWidth, '0px', 'Edit notice has no border box');

  await composer.fill('Summarize the diff concisely');
  await page.getByRole('button', { name: 'Save queued message' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-text')[0]?.textContent === 'Summarize the diff concisely');

  // 5) Click Steer on the different-model item -> transitions to steering, and Cancel steer remains available
  await page.locator('.composer-queue-row').first().getByRole('button', { name: 'Steer with queued message' }).click();
  await page.waitForFunction(() => document.querySelector('.composer-queue-row')?.getAttribute('data-state') === 'steering');
  await page.locator('.composer-queue-row').first().getByRole('button', { name: 'Cancel steering message' }).waitFor();

  // 6) Remove remaining queued item -> sends task.queue.cancel
  await page.locator('.composer-queue-row').nth(1).getByRole('button', { name: 'Remove queued message' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-row').length === 1);

  // 7) Cancel the steering item -> removes it cleanly so steering can never trap the user
  await page.locator('.composer-queue-row').first().getByRole('button', { name: 'Cancel steering message' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-row').length === 0);

  // 8) With Claude Sonnet 4 selected while running on model-a, Stop & continue restarts with the new model
  await page.getByRole('button', { name: 'Stop & continue with Claude Sonnet 4' }).click();
  await page.waitForFunction(() => window.__queueTest.commands.some(c => c.kind === 'task.resume'));

  const sentKinds = await page.evaluate(() => window.__queueTest.commands.map(c => c.kind));
  assert.deepEqual(sentKinds, [
    'task.queue.enqueue',
    'task.queue.enqueue',
    'task.queue.move',
    'task.queue.update',
    'task.queue.steer',
    'task.queue.cancel',
    'task.queue.cancel',
    'task.resume',
  ]);
  const resumeCmd = await page.evaluate(() => window.__queueTest.commands.at(-1));
  assert.deepEqual(resumeCmd.payload, {
    force: true,
    modelRef: { providerId: 'prov-b', modelId: 'model-b' },
  });
  await composer.fill('Keep the build and revisit the tests');
  await page.getByRole('button', { name: 'Steer now' }).click();
  await page.waitForFunction(() => window.__queueTest.commands.at(-1)?.payload.delivery === 'steer');
  assert.equal(await page.evaluate(() => window.__queueTest.commands.at(-1).payload.text), 'Keep the build and revisit the tests');

  await page.locator('.model-picker-trigger').click();
  await page.getByText('GLM 5.3 Flash', { exact: true }).click();
  await composer.fill('Switch models and explain the failing test');
  await page.getByRole('button', { name: 'Send & restart' }).click();
  assert.deepEqual(await page.evaluate(() => window.__queueTest.commands.at(-1).payload), {
    delivery: 'steer', text: 'Switch models and explain the failing test', modelRef: { providerId: 'prov-a', modelId: 'model-a' },
  });

  await page.evaluate(() => window.__queueTest.pause());
  await composer.fill('Continue after the timeout');
  await page.getByRole('button', { name: 'Send & continue' }).click();
  assert.deepEqual(await page.evaluate(() => {
    const { kind, payload } = window.__queueTest.commands.at(-1);
    return { kind, payload };
  }), {
    kind: 'task.resume',
    payload: { text: 'Continue after the timeout', modelRef: { providerId: 'prov-a', modelId: 'model-a' } },
  });

  await page.getByRole('button', { name: 'Copy task context' }).click();
  const handoff = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(handoff, /Active run task/);
  assert.match(handoff, /Build completed\. Tests remain\./);
  assert.doesNotMatch(handoff, /Working through build steps|Continue after the timeout/);
  assert.deepEqual(pageErrors, [], 'No uncaught page errors');
  console.log('Message queue UI browser test passed.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolvePromise => server.close(resolvePromise));
}
