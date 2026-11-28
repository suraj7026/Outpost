import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import {
  browserEnvironment,
  browserProfileRootFromEnvironment,
  launchTaskBrowser,
} from './engine.js';

import { BrowserWorker } from './worker.js';
import { BrowserEgressProxy } from './ssrf-proxy.js';

test('browser environment strips coordinator secrets and allows only safe display/Chrome vars', () => {
  const env = browserEnvironment({
    PATH: '/usr/bin:/bin',
    HOME: '/var/lib/outpost',
    LANG: 'C.UTF-8',
    OUTPOST_CHROME_BINARY: '/usr/bin/google-chrome-stable',
    OUTPOST_HOST_TOKEN: 'secret-host-token',
    OLLAMA_API_KEY: 'secret-ollama-key',
    OUTPOST_PAIRING_TOKEN: 'secret-pairing',
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin:/bin',
    HOME: '/var/lib/outpost',
    LANG: 'C.UTF-8',
    OUTPOST_CHROME_BINARY: '/usr/bin/google-chrome-stable',
  });
  assert.equal(browserProfileRootFromEnvironment('/data', {}), '/data/chrome-profiles');
  assert.equal(browserProfileRootFromEnvironment('/data', { OUTPOST_CHROME_PROFILE_DIR: '/custom/profiles' }), '/custom/profiles');
});

test('an aborted browser launch does not start Chromium', async () => {
  await assert.rejects(
    launchTaskBrowser({ profileDir: '/tmp/unused', signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
});

test('Playwright observes, clicks, captures, and closes a real Chrome page', async t => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-playwright-'));
  const fixture = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<title>Outpost test</title><button onclick="this.textContent='Clicked'">Show results</button>
      <input type="password" aria-label="Password" value="synthetic-test-secret">
      <button onclick="alert('Page notice')">Show alert</button>`);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const address = fixture.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = await BrowserEgressProxy.start({
    resolver: async () => ['93.184.216.34'],
    dialTarget: () => ({ host: '127.0.0.1', port: address.port }),
  });
  let driver;
  try {
    try {
      driver = await launchTaskBrowser({ profileDir: join(root, 'profile'), proxyServer: proxy.proxyUrl });
    } catch (error) {
      if (error instanceof Error && /Executable doesn't exist/.test(error.message)) {
        t.skip('Playwright headless Chromium is not installed');
        return;
      }
      throw error;
    }
    assert.equal((await driver.status()).url, 'about:blank');
    await assert.rejects(driver.interact({ action: 'navigate', url: 'file:///unused' }), { code: 'browser_web_url_required' });
    await driver.interact({ action: 'navigate', url: 'http://fixture.example/' });
    const before = await driver.observe({ includeImage: true });
    assert.equal(before.title, 'Outpost test');
    assert.ok(before.imageBase64);
    assert.equal(JSON.stringify(before).includes('synthetic-test-secret'), false);
    const button = before.elements.find(element => element.label === 'Show results');
    assert.ok(button, JSON.stringify({ text: before.text, elements: before.elements }));
    const after = await driver.act({ action: 'click', ref: button.ref, includeImage: false });
    assert.match(after.text, /Clicked/);
    const screenshot = await driver.screenshot({ format: 'png' });
    assert.equal(screenshot.mimeType, 'image/png');
    const alert = after.elements.find(element => element.label === 'Show alert');
    assert.ok(alert);
    await driver.setOwnerControl(true);
    const clickedAlert = driver.interact({ action: 'click', ref: alert.ref });
    let dialog;
    for (let attempt = 0; attempt < 20 && !dialog; attempt++) {
      dialog = (await driver.status()).tabs[0]?.dialog;
      if (!dialog) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(dialog?.message, 'Page notice');
    await assert.rejects(driver.observe(), { code: 'browser_control_held' });
    await driver.interact({ action: 'dialog', dialogId: dialog.id, accept: true });
    await clickedAlert;
    await driver.setOwnerControl(false);

    await driver.resize(820, 460);
    await driver.interact({ action: 'new_tab' });
    const tabs = (await driver.status()).tabs;
    const context = Reflect.get(driver, 'context') as BrowserContext;
    const firstPage = context.pages()[0]!;
    const cdp = await context.newCDPSession(firstPage);
    const crashed = firstPage.waitForEvent('crash', { timeout: 5_000 });
    void cdp.send('Page.crash').catch(() => {});
    await crashed;
    assert.equal((await driver.status()).tabs[0]?.crashed, true);
    await driver.interact({ action: 'reload', tabId: tabs[0]!.tabId });
    const recovered = (await driver.status()).tabs;
    assert.deepEqual(recovered.map(tab => tab.tabId), tabs.map(tab => tab.tabId));
    assert.equal(recovered[0]?.pageGeneration, 1);
    assert.equal(recovered[0]?.crashed, false);
    assert.equal(recovered[1]?.active, true);
    assert.deepEqual(context.pages().find(page => page.url() === 'http://fixture.example/')?.viewportSize(), { width: 820, height: 460 });

    let closed = 0;
    driver.onClose(() => { closed++; });
    await driver.close();
    assert.equal(closed, 1);
    assert.equal(driver.isAlive(), false);
  } finally {
    await driver?.close();
    await proxy.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervised Chromium streams the same tab across viewer detach and changes viewport safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-browser-worker-'));
  const worker = new BrowserWorker();
  try {
    const driver = await worker.create({ profileDir: root });
    const first = (await driver.status()).tabs[0]!;
    const getFrame = async (tabId: string, width: number, height: number) => {
      let detach: (() => void) | undefined;
      let timeout: NodeJS.Timeout | undefined;
      try {
        const wait = new Promise<void>((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('Page stream timed out')), 5_000);
          void driver.watch(tabId, frame => {
            if (frame.width === width && frame.height === height) resolve();
          }).then(stop => { detach = stop; }, reject);
        });
        await wait;
      } finally { clearTimeout(timeout); detach?.(); }
    };
    await getFrame(first.tabId, 1280, 720);
    await driver.resize(820, 460);
    await getFrame(first.tabId, 820, 460);
    await driver.interact({ action: 'new_tab' });
    const second = (await driver.status()).tabs.find(tab => tab.active)!;
    assert.notEqual(second.tabId, first.tabId);
    await driver.interact({ action: 'close_tab', tabId: first.tabId });
    assert.equal((await driver.status()).tabs[0]?.tabId, second.tabId);
    await driver.interact({ action: 'click', x: 640, y: 420 });
    const afterClick = (await driver.status()).tabs[0]?.pointer;
    assert.equal(afterClick?.x, 640);
    assert.equal(afterClick?.y, 420);
    assert.equal(afterClick?.action, 'click');
    await driver.interact({ action: 'scroll', direction: 'down', amount: 2 });
    const afterScroll = (await driver.status()).tabs[0]?.pointer;
    assert.equal(afterScroll?.x, 640);
    assert.equal(afterScroll?.y, 420);
    assert.equal(afterScroll?.action, 'scroll');
    assert.ok((afterScroll?.seq ?? 0) > (afterClick?.seq ?? 0));
    await driver.setOwnerControl(true);
    await driver.interact({ action: 'click', x: 100, y: 100 });
    const afterHumanClick = (await driver.status()).tabs[0]?.pointer;
    assert.equal(afterHumanClick?.seq, afterScroll?.seq);
    await driver.close();
  } finally {
    await worker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
