import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserEnvironment,
  browserProfileRootFromEnvironment,
  findChromeBinary,
  cloneChromeProfile,
  launchTaskBrowser,
} from './engine.js';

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

test('cloneChromeProfile copies persistent cookies/passwords while skipping caches and locks', () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-chrome-clone-'));
  try {
    const primary = join(root, 'primary');
    const copy = join(root, 'task-clone');
    mkdirSync(join(primary, 'Default', 'Cache'), { recursive: true });
    writeFileSync(join(primary, 'Default', 'Login Data'), 'saved-passwords');
    writeFileSync(join(primary, 'Default', 'Cache', 'blob'), 'skip-cache');
    writeFileSync(join(primary, 'SingletonLock'), 'stale-lock');
    writeFileSync(join(primary, 'DevToolsActivePort'), '9222\n/devtools/browser/1\n');

    cloneChromeProfile(primary, copy);
    assert.equal(readFileSync(join(copy, 'Default', 'Login Data'), 'utf8'), 'saved-passwords');
    assert.equal(existsSync(join(copy, 'Default', 'Cache')), false);
    assert.equal(existsSync(join(copy, 'SingletonLock')), false);
    assert.equal(existsSync(join(copy, 'DevToolsActivePort')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('aborted and invalid browser launches fail before starting Chrome', async () => {
  await assert.rejects(
    launchTaskBrowser({ profileDir: '/tmp/unused', startUrl: 'https://example.com', signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
  await assert.rejects(
    launchTaskBrowser({ profileDir: '/tmp/unused', startUrl: 'file:///unused' }),
    /browser_web_url_required/,
  );
});

test('Playwright observes, clicks, captures, and closes a real Chrome page', async t => {
  let chromeBinary: string;
  try { chromeBinary = findChromeBinary(); } catch { t.skip('No system Chrome installed'); return; }
  const root = mkdtempSync(join(tmpdir(), 'outpost-playwright-'));
  const fixture = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Outpost test</title><button onclick="this.textContent=\'Clicked\'">Show results</button>');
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
    driver = await launchTaskBrowser({
      profileDir: join(root, 'profile'), startUrl: 'http://fixture.example/', chromeBinary,
      proxyServer: proxy.proxyUrl, headless: true, enableVnc: false,
    });
    const before = await driver.observe({ includeImage: true });
    assert.equal(before.title, 'Outpost test');
    assert.ok(before.imageBase64);
    const button = before.elements.find(element => element.label === 'Show results');
    assert.ok(button, JSON.stringify({ text: before.text, elements: before.elements }));
    const after = await driver.act({ action: 'click', ref: button.ref, includeImage: false });
    assert.match(after.text, /Clicked/);
    const screenshot = await driver.screenshot({ format: 'png' });
    assert.equal(screenshot.mimeType, 'image/png');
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
