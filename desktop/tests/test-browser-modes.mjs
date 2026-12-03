import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { chromium, webkit } from 'playwright';
import { WebSocketServer } from 'ws';
import { openInitialTestChat } from '../chat-test-navigation.mjs';

const root = resolve('desktop/dist');
const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
const render = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await render.setContent('<main style="padding:50px"><h1>Outpost test webpage</h1></main>');
const jpeg = await render.screenshot({ type: 'jpeg' });
await render.close();

const server = createServer((request, response) => {
  const file = resolve(root, new URL(request.url, 'http://local').pathname.slice(1) || 'index.html');
  if (!file.startsWith(root + '/') || !existsSync(file)) { response.writeHead(404).end(); return; }
  response.setHeader('content-type', {
    '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  }[extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
const streams = new WebSocketServer({ noServer: true });
let connections = 0;
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, 'http://local');
  if (url.pathname !== '/v1/browser/stream') return socket.destroy();
  streams.handleUpgrade(request, socket, head, ws => {
    connections++;
    const tabId = url.searchParams.get('ticket') || 'alpha';
    const metadata = Buffer.from(JSON.stringify({
      frameId: 'fixture-frame', sessionId: 'fixture-session', tabId,
      document: 1, viewport: 0, width: 1280, height: 720,
    }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(metadata.length);
    ws.send(Buffer.concat([size, metadata, jpeg]));
  });
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  for (const width of [1440, 900]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, colorScheme: 'dark' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const port = server.address().port;
    await page.addInitScript(({ port }) => {
      const row = (kind, id, data) => ({ kind, id, revision: 1, updatedAt: '2026-11-24T10:00:00Z', data });
      const records = [
        row('task', 'browser-task', { goal: 'Use the server browser', profile: 'browser', state: 'running' }),
        row('browser', 'browser-task', { taskId: 'browser-task', state: 'idle', mode: 'direct', engine: 'chromium-headless' }),
      ];
      const tabs = [
        { tabId: 'alpha', url: 'https://example.com/', title: 'Example Domain', active: true, pointer: { x: 540, y: 420, action: 'click', seq: 1, at: Date.now() } },
        { tabId: 'beta', url: 'https://example.org/', title: 'Second tab', active: false, pointer: { x: 300, y: 260, action: 'hover', seq: 2, at: Date.now() } },
      ].map(tab => ({ ...tab, canGoBack: false, canGoForward: false, crashed: false, loading: false, document: 1, viewport: 0 }));
      let control = null;
      let searchChallenge = false;
      window.__browserRequests = [];
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: () => 1,
        unregisterCallback() {},
        async invoke(command, args) {
          if (command === 'environment_list') return { registry: { version: 1, legacyMutationsRetired: false, selectedEnvironmentId: null, environments: {} }, legacy: { endpoint: null, pending: false } };
          if (command === 'connection_info') return { endpoint: 'Synthetic transport', deviceId: 'fixture', pending: false, nativeSidebar: false };
          if (command === 'stream_events') return new Promise(() => {});
          if (command.startsWith('plugin:')) return;
          if (command === 'browser_stream_url') return `ws://127.0.0.1:${port}/v1/browser/stream?ticket=${args.ticket}`;
          if (command === 'browser_request') {
            const req = args.payload;
            window.__browserRequests.push(req);
            if (req.type === 'stream_ticket') return { ticket: req.tabId ?? tabs.find(tab => tab.active)?.tabId };
            if (req.type === 'take') {
              control = { leaseId: 'fixture-lease', holder: 'fixture', state: 'human', expiresAt: Date.now() + 180_000 };
              if (req.tabId) tabs.forEach(tab => { tab.active = tab.tabId === req.tabId; });
              return control;
            }
            if (req.type === 'input' && req.input?.action === 'navigate') {
              searchChallenge = req.input.url.startsWith('https://www.google.com/search?');
            }
            if (req.type === 'release') {
              if (searchChallenge) return { ...control, resumed: false, blocked: 'Google Search is still asking for human verification.' };
              control = { ...control, state: 'released' };
              return { ...control, resumed: true };
            }
            return { applied: true };
          }
          if (command === 'query') {
            if (args.kind === 'snapshot') return { protocolVersion: 1, cursor: 1, records };
            if (args.kind === 'runtime') return { configured: true, model: 'fixture:cloud', browserEngine: 'chromium-headless', browserDirect: true, browserTakeover: true, browserPageStream: true, browserProtocol: 2 };
            if (args.kind === 'models') return { models: ['fixture:cloud'], defaultModel: 'fixture:cloud' };
            if (args.kind === 'events') return { events: [], nextCursor: 1, hasMore: false };
            if (args.kind === 'workspace.files') return { files: [], truncated: false };
            if (args.kind === 'browser.frame') return {
              sessionId: 'fixture-session', controlEpoch: 'fixture-epoch', tabs: structuredClone(tabs),
              control: structuredClone(control), session: { state: 'idle' },
            };
          }
          return {};
        },
      };
    }, { port });

    await page.goto(`http://127.0.0.1:${port}`);
    await openInitialTestChat(page);
    await page.getByRole('button', { name: 'Show live browser' }).click();
    const viewer = page.getByRole('region', { name: 'Task browser' });
    const image = viewer.getByRole('img', { name: 'Webpage preview: Example Domain' });
    await image.waitFor();
    assert.equal(await viewer.getByRole('tab', { name: 'Example Domain' }).getAttribute('aria-selected'), 'true');
    assert.equal(await viewer.getByRole('textbox', { name: 'Search or enter a URL' }).getAttribute('readonly'), '');
    assert.equal(await viewer.locator(':scope > :first-child').getAttribute('class'), 'browser-tab-strip');
    const stage = viewer.locator('.browser-page-stage');
    const stageBounds = await stage.boundingBox();
    assert.ok(stageBounds && stageBounds.height > 500);
    const expectedSplitW = Math.max(480, Math.min(2560, Math.floor(Math.round(stageBounds.width) / 2) * 2));
    const expectedSplitH = Math.max(400, Math.min(1600, Math.floor(Math.round(stageBounds.height) / 2) * 2));
    // Viewing Pi's browser auto-resizes to exact visible stage viewport without needing Take control / leaseId
    await page.waitForFunction(({ w, h }) => window.__browserRequests.some(request =>
      request.type === 'resize' && !request.leaseId && request.layout === 'vertical' && request.width === w && request.height === h
    ), { w: expectedSplitW, h: expectedSplitH });

    // Browser size picker switches between Full screen and Split view, dynamically matching each viewport
    await viewer.getByLabel('Browser size').click();
    await viewer.getByRole('menuitemradio', { name: /Full screen/i }).click();
    await page.locator('.workspace-panel-full').waitFor();
    const fullBounds = await stage.boundingBox();
    assert.ok(fullBounds && fullBounds.width >= width - 2);
    const expectedFullW = Math.max(480, Math.min(2560, Math.floor(Math.round(fullBounds.width) / 2) * 2));
    const expectedFullH = Math.max(400, Math.min(1600, Math.floor(Math.round(fullBounds.height) / 2) * 2));
    await page.waitForFunction(({ w, h }) => window.__browserRequests.some(request =>
      request.type === 'resize' && request.layout === 'fullscreen' && request.width === w && request.height === h
    ), { w: expectedFullW, h: expectedFullH });

    await viewer.getByLabel('Browser size').click();
    await viewer.getByRole('menuitemradio', { name: /Split view/i }).click();
    await page.locator('.workspace-panel-full').waitFor({ state: 'hidden' });
    await page.waitForFunction(({ w, h }) => window.__browserRequests.filter(request =>
      request.type === 'resize' && request.layout === 'vertical' && request.width === w && request.height === h
    ).length >= 2, { w: expectedSplitW, h: expectedSplitH });

    const agentCursor = stage.locator('.browser-agent-cursor');
    await agentCursor.waitFor({ state: 'visible' });
    const cursorTransform = await agentCursor.evaluate(el => getComputedStyle(el).transform);
    assert.ok(cursorTransform && cursorTransform !== 'none', 'Agent cursor is positioned with a compositor transform');

    await viewer.getByRole('tab', { name: 'Second tab' }).click();
    await viewer.getByRole('img', { name: 'Webpage preview: Second tab' }).waitFor();
    await viewer.getByRole('button', { name: 'Take control', exact: true }).click();
    await viewer.getByRole('button', { name: 'Return to agent', exact: true }).waitFor();
    assert.equal(await agentCursor.count(), 0, 'Agent cursor hides while human owns browser control');
    await stage.locator('textarea').waitFor();
    const bounds = await stage.boundingBox();
    assert.ok(bounds);
    await stage.click({ position: { x: bounds.width / 2, y: 60 } });
    await page.keyboard.insertText('fixture input');
    await page.waitForFunction(() => window.__browserRequests.some(request => request.input?.action === 'text' && request.tabId === 'beta'));

    const beforeExpand = connections;
    await viewer.getByRole('button', { name: 'Expand browser' }).click();
    await page.locator('.workspace-panel-full').waitFor();
    await viewer.getByRole('img', { name: 'Webpage preview: Second tab' }).waitFor();
    assert.equal(connections, beforeExpand);
    await viewer.getByRole('button', { name: 'Restore split view' }).click();
    await page.locator('.workspace-panel-full').waitFor({ state: 'hidden' });

    const address = viewer.getByRole('textbox', { name: 'Search or enter a URL' });
    await address.fill('outpost browser');
    await address.press('Enter');
    await page.waitForFunction(() => window.__browserRequests.some(request => request.input?.url === 'https://www.google.com/search?q=outpost+browser'));
    await viewer.getByRole('button', { name: 'Return to agent', exact: true }).click();
    await viewer.getByRole('alert').getByText('Google Search is still asking for human verification.').waitFor();
    assert.equal(await viewer.getByRole('tab', { name: 'Second tab' }).getAttribute('aria-selected'), 'true');
    await address.fill('https://drive.google.com/');
    await address.press('Enter');
    await page.waitForFunction(() => window.__browserRequests.some(request => request.input?.url === 'https://drive.google.com/' && request.tabId === 'beta'));
    await viewer.getByRole('button', { name: 'Return to agent', exact: true }).click();
    await viewer.getByRole('button', { name: 'Take control', exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Browser tabs, page stream, takeover, and responsive layout passed in ${engine.name()}.`);
} finally {
  for (const socket of streams.clients) socket.terminate();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
