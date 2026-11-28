import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';

const root = resolve('desktop/dist');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const EPOCH = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const server = createServer((req, res) => {
  const path = resolve(root, new URL(req.url, 'http://fixture').pathname.slice(1) || 'index.html');
  if (!path.startsWith(root + '/') || !existsSync(path)) return res.writeHead(404).end();
  res.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.woff2': 'font/woff2' }[extname(path)] || 'application/octet-stream');
  res.end(readFileSync(path));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', error => errors.push(error.message));

  await page.addInitScript(({ A, T1, T2, EPOCH }) => {
    window.isTauri = true;
    window.__browserRequests = [];
    window.__browserFrameCalls = 0;
    const saved = { environmentId: A, label: 'Studio server', routes: ['https://fixture.invalid'], activeRoute: 'https://fixture.invalid' };
    const callbacks = new Map();
    let cbSeq = 0;
    let streamCbId = null;
    let streamIndex = 0;
    let cursor = 10;

    const nowIso = () => new Date().toISOString();
    window.__records = [
      { id: T1, kind: 'task', revision: 1, updatedAt: nowIso(), data: { taskId: T1, goal: 'Check movie showtimes', profile: 'browser', state: 'running', model: 'fixture' } },
      { id: T2, kind: 'task', revision: 1, updatedAt: nowIso(), data: { taskId: T2, goal: 'Previous chat', profile: 'browser', state: 'verifying', model: 'fixture' } },
      // Previous chat T2 still has an idle browser held in memory
      { id: T2, kind: 'browser', revision: 1, updatedAt: nowIso(), data: { taskId: T2, state: 'idle', mode: 'direct', engine: 'chromium-headless', url: 'https://old.example', action: 'Ready' } },
    ];
    window.__openBrowsers = new Set([T2]);

    window.__pushRecords = (incoming) => {
      cursor += 1;
      for (const rec of incoming) {
        const idx = window.__records.findIndex(r => r.kind === rec.kind && r.id === rec.id);
        if (idx >= 0) window.__records[idx] = rec;
        else window.__records.push(rec);
      }
      if (streamCbId) {
        callbacks.get(streamCbId)?.({ index: streamIndex++, message: { type: 'records', cursor, records: structuredClone(incoming) } });
      }
    };

    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback(fn) { const id = ++cbSeq; callbacks.set(id, fn); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args = {}) {
        if (command.startsWith('plugin:') || ['set_sidebar_window_controls', 'sidebar_pointer_inside', 'connections_wake', 'set_window_blur', 'disconnect'].includes(command)) return;
        if (command === 'setup_list' || command === 'setup_history_list') return [];
        if (command === 'environment_list') {
          return { registry: { version: 1, legacyMutationsRetired: true, selectedEnvironmentId: A, environments: { [A]: saved } } };
        }
        if (command === 'environment_connection_info') {
          return { endpoint: 'https://fixture.invalid', deviceId: 'dev-1', publicKey: '', pending: false, pendingError: null, nativeSidebar: false, lifecycle: { state: 'connected', error: null } };
        }
        if (command === 'environment_stream_events') {
          streamCbId = args.channel?.id ?? null;
          streamIndex = 0;
          callbacks.get(streamCbId)?.({ index: streamIndex++, message: { type: 'snapshot', cursor, records: structuredClone(window.__records), live: [] } });
          return new Promise(() => {});
        }
        if (command === 'environment_query') {
          if (args.kind === 'snapshot') return { protocolVersion: 2, records: structuredClone(window.__records), cursor };
          if (args.kind === 'runtime') {
            return {
              piManagement: false,
              configured: true,
              defaultTaskMode: 'full_control',
              browserDirect: true,
              browserTakeover: true,
              browserPageStream: true,
              browserProtocol: 2,
              browserEngine: 'chromium-headless',
              openBrowsers: window.__openBrowsers.size,
              browserControlEpoch: EPOCH,
              unrestrictedCommands: true,
            };
          }
          if (args.kind === 'models') return { models: ['fixture'], defaultModel: 'fixture' };
          if (args.kind === 'events') return { events: [], hasMore: false, nextCursor: cursor };
          if (args.kind === 'workspace.files') return { files: [], truncated: false };
          if (args.kind === 'browser.frame') {
            window.__browserFrameCalls++;
            const taskId = args.payload?.taskId;
            const rec = window.__records.find(r => r.kind === 'browser' && r.id === taskId);
            const otherOpenBrowserCount = [...window.__openBrowsers].filter(id => id !== taskId).length;
            return {
              session: rec?.data ?? null,
              sessionId: window.__openBrowsers.has(taskId) ? taskId : null,
              tabs: [],
              control: null,
              controlEpoch: EPOCH,
              openBrowserCount: window.__openBrowsers.size,
              otherOpenBrowserCount,
              serverNow: Date.now(),
            };
          }
          return {};
        }
        if (command === 'environment_browser_request') {
          const payload = args.payload ?? {};
          window.__browserRequests.push(structuredClone(payload));
          if (payload.type === 'close_others') {
            let closedCount = 0;
            const closedTaskIds = [];
            for (const id of [...window.__openBrowsers]) {
              if (id === payload.taskId) continue;
              window.__openBrowsers.delete(id);
              closedCount += 1;
              closedTaskIds.push(id);
              window.__pushRecords([{
                id,
                kind: 'browser',
                revision: 2,
                updatedAt: nowIso(),
                data: { taskId: id, state: 'closed', mode: 'direct', engine: 'chromium-headless', url: 'https://old.example', action: 'Closed idle browser from another chat' },
              }]);
            }
            return { closedCount, closedTaskIds, skippedCount: 0, remainingCount: window.__openBrowsers.size, serverNow: Date.now() };
          }
          if (payload.type === 'close_all') {
            const closedTaskIds = [...window.__openBrowsers];
            window.__openBrowsers.clear();
            for (const id of closedTaskIds) {
              window.__pushRecords([{
                id,
                kind: 'browser',
                revision: 3,
                updatedAt: nowIso(),
                data: { taskId: id, state: 'closed', mode: 'direct', engine: 'chromium-headless', url: 'https://district.in/movies', action: 'Closed by owner' },
              }]);
            }
            return { closedCount: closedTaskIds.length, closedTaskIds, skippedCount: 0, remainingCount: 0, serverNow: Date.now() };
          }
          return { serverNow: Date.now() };
        }
        if (command === 'environment_agent_request') {
          return { piVersion: '1.5.2', releaseId: 'host-' + 'a'.repeat(20), extensions: [], extensionStates: {}, manifest: null };
        }
        if (command === 'server_update_status' || command === 'server_update_check') {
          return {
            environmentId: A,
            bundled: { id: 'host-' + 'a'.repeat(20), size: 1024, sha256: 'a'.repeat(64) },
            server: { schema: 2, updaterReady: true, currentRelease: 'host-' + 'a'.repeat(20), previousRelease: null, state: 'idle', stage: 'Ready', operationId: null, targetRelease: null, startedAt: null, updatedAt: null, finishedAt: null, error: null, logTail: null, releases: [] },
            updateAvailable: false,
          };
        }
        return {};
      },
    };
  }, { A, T1, T2, EPOCH });

  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  // Open chat T1 from sidebar
  const chatBtn = page.locator(`button[data-task-id="${T1}"]`);
  await chatBtn.waitFor({ state: 'attached', timeout: 10_000 });
  await chatBtn.evaluate(node => node.click());
  await page.locator('.task-workspace-heading').waitFor({ timeout: 10_000 });

  const workspacePanel = page.locator('#task-resources.workspace-panel');
  assert.equal(await workspacePanel.isVisible(), false, 'Workspace panel starts closed before agent uses browser');

  const closePane = async () => {
    await page.locator('.task-workspace-heading').getByRole('button', { name: 'Open browser full window' }).click();
    await page.getByRole('button', { name: 'Close workspace' }).click();
    await workspacePanel.waitFor({ state: 'hidden', timeout: 5_000 });
  };

  await page.getByRole('button', { name: 'Open workspace' }).click();
  const menu = workspacePanel.getByLabel('More browser actions');
  await menu.click();
  const clearPrevBtn = workspacePanel.getByRole('button', { name: 'Close other idle browsers' });
  await clearPrevBtn.waitFor({ state: 'visible', timeout: 5_000 });
  await clearPrevBtn.click();
  await page.waitForFunction(() => window.__browserRequests.some(r => r.type === 'close_others'), null, { timeout: 5_000 });
  await menu.click();
  await clearPrevBtn.waitFor({ state: 'hidden', timeout: 5_000 });
  await menu.click();
  await closePane();
  await page.evaluate(() => { window.__browserFrameCalls = 0; });

  const pushBrowser = (revision, state, visible, showNonce) => page.evaluate(({ taskId, revision, state, visible, showNonce }) => {
    window.__pushRecords([{
      id: taskId,
      kind: 'browser',
      revision,
      updatedAt: new Date().toISOString(),
      data: { taskId, state, visible, showNonce, mode: 'direct', engine: 'chromium-headless', url: 'https://district.in/movies' },
    }]);
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { taskId: T1, revision, state, visible, showNonce });

  await page.evaluate(taskId => window.__pushRecords([{
    id: 'stream-open-1',
    kind: 'tool_stream',
    revision: 1,
    updatedAt: new Date().toISOString(),
    data: { taskId, name: 'browser.open', state: 'preparing', callId: 'c1', output: '' },
  }]), T1);
  await pushBrowser(1, 'starting', false, 0);
  const showLive = page.getByRole('button', { name: 'Show live browser' });
  await showLive.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await workspacePanel.isVisible(), false, 'Background launch keeps the browser pane closed');
  assert.equal(await page.evaluate(() => window.__browserFrameCalls), 0, 'Background launch does not connect the desktop viewer');

  await pushBrowser(2, 'running', true, 1);
  await workspacePanel.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await workspacePanel.getAttribute('data-active-tab'), 'browser', 'Explicit show opens the browser pane');

  await page.evaluate(taskId => { window.__openBrowsers.add(taskId); }, T1);
  await pushBrowser(3, 'idle', true, 1);
  await closePane();
  await pushBrowser(4, 'running', true, 1);
  assert.equal(await workspacePanel.isVisible(), false, 'Further browser activity honors the dismissal');

  await showLive.click();
  await workspacePanel.waitFor({ state: 'visible', timeout: 5_000 });
  await closePane();
  await pushBrowser(5, 'idle', true, 2);
  await workspacePanel.waitFor({ state: 'visible', timeout: 5_000 });
  await closePane();

  await page.evaluate(taskId => window.__pushRecords([{
    id: 'browser-handoff',
    kind: 'inbox',
    revision: 1,
    updatedAt: new Date().toISOString(),
    data: { taskId, category: 'browser_human_needed', state: 'pending', body: 'Complete sign-in' },
  }]), T1);
  await workspacePanel.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await workspacePanel.getAttribute('data-active-tab'), 'browser', 'Handoff opens the live browser pane');

  // 4. Settings -> Server update shows "1 open" and "Close all browsers" button that dispatches close_all!
  await page.evaluate(({ A }) => { window.location.hash = `settings/servers/${A}/runtime`; }, { A });
  const closeAllBtn = page.getByRole('button', { name: 'Close all browsers' });
  await closeAllBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await closeAllBtn.click();
  await page.waitForFunction(() => window.__browserRequests.some(r => r.type === 'close_all'), null, { timeout: 5_000 });
  await closeAllBtn.waitFor({ state: 'hidden', timeout: 5_000 });

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('Quiet browsing, explicit show, owner handoff, and browser cleanup passed.');
} finally {
  await browser.close();
  server.close();
}
