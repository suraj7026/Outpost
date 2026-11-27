import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';

const root = resolve('desktop/dist');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const server = createServer((req, res) => {
  const path = resolve(root, new URL(req.url, 'http://fixture').pathname.slice(1) || 'index.html');
  if (!path.startsWith(root + '/') || !existsSync(path)) return res.writeHead(404).end();
  res.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' }[extname(path)] || 'application/octet-stream');
  res.end(readFileSync(path));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', error => errors.push(error.message));

  await page.addInitScript(({ A }) => {
    window.isTauri = true;
    window.__calls = [];
    window.__bundled = {
      id: 'host-' + 'b'.repeat(20),
      commit: 'abc12345',
      size: 32 * 1024 * 1024,
      sha256: 'c'.repeat(64),
      sequence: 10,
      piVersion: '1.5.2',
      extensions: [{ name: 'pi-ollama-cloud', version: '0.13.1' }],
      signed: true,
    };
    window.__serverUpdate = {
      schema: 2,
      updaterReady: false,
      currentRelease: 'host-' + 'a'.repeat(20),
      previousRelease: null,
      state: 'idle',
      stage: 'Server needs one-time v2 updater migration',
      operationId: null,
      targetRelease: null,
      startedAt: null,
      updatedAt: null,
      finishedAt: null,
      error: null,
      logTail: null,
      releases: ['host-' + 'a'.repeat(20)],
    };
    window.__migration = {
      available: false,
      target: null,
      needsPassword: false,
    };
    const saved = { environmentId: A, label: 'Studio server', routes: ['https://fixture.invalid'], activeRoute: 'https://fixture.invalid' };
    const callbacks = new Map();
    let cbSeq = 0;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback(fn) { const id = ++cbSeq; callbacks.set(id, fn); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args = {}) {
        window.__calls.push({ command, args: structuredClone(args) });
        if (command.startsWith('plugin:') || ['set_sidebar_window_controls', 'sidebar_pointer_inside', 'connections_wake', 'set_window_blur', 'disconnect'].includes(command)) return;
        if (command === 'setup_list' || command === 'setup_history_list') return [];
        if (command === 'environment_list') {
          return { registry: { version: 1, legacyMutationsRetired: true, selectedEnvironmentId: A, environments: { [A]: saved } } };
        }
        if (command === 'environment_connection_info') {
          const legacyOnly = Boolean(window.__legacyUpdateOnly || sessionStorage.getItem('__legacyUpdateOnly') === '1');
          return {
            endpoint: 'https://fixture.invalid',
            deviceId: 'dev-1',
            publicKey: '',
            pending: false,
            pendingError: null,
            nativeSidebar: false,
            legacyUpdateOnly: legacyOnly,
            lifecycle: legacyOnly
              ? { state: 'update_required', error: 'Server update required: this server still uses legacy request signing. Push the latest server update to reconnect.' }
              : { state: 'connected', error: null },
          };
        }
        if (command === 'environment_stream_events') {
          callbacks.get(args.channel?.id)?.({ index: 0, message: { type: 'snapshot', cursor: 1, records: [], live: [] } });
          return new Promise(() => {});
        }
        if (command === 'environment_query') {
          if (args.kind === 'snapshot') return { protocolVersion: 2, records: [], events: [], cursor: 1 };
          if (args.kind === 'runtime') return { piManagement: true, configured: true, defaultTaskMode: 'full_control', browserDirect: false };
          if (args.kind === 'environment') return { environmentId: A, label: 'Studio server', protocolVersion: 2, runtime: { release: window.__serverUpdate.currentRelease } };
          if (args.kind === 'events') return { events: [], hasMore: false, nextCursor: 1 };
          return {};
        }
        if (command === 'environment_agent_request') {
          return {
            piVersion: '1.5.2',
            releaseId: window.__serverUpdate.currentRelease,
            extensions: [{ name: 'pi-ollama-cloud', version: '0.13.1' }],
            extensionStates: { 'pi-ollama-cloud': 'enabled' },
            manifest: { id: window.__serverUpdate.currentRelease, piVersion: '1.5.2', sequence: 9, extensions: [] },
            config: { revision: 1, defaultTaskMode: 'full_control', extensions: { enabled: { 'pi-ollama-cloud': true } } },
          };
        }
        if (command === 'server_update_status' || command === 'server_update_check') {
          const legacyOnly = Boolean(window.__legacyUpdateOnly || sessionStorage.getItem('__legacyUpdateOnly') === '1');
          if (legacyOnly && !window.__legacyInitialized) {
            window.__legacyInitialized = true;
            window.__serverUpdate.updaterReady = true;
            window.__serverUpdate.currentRelease = 'host-' + 'a'.repeat(20);
            window.__serverUpdate.previousRelease = 'host-' + '0'.repeat(20);
            window.__serverUpdate.state = 'idle';
            window.__serverUpdate.stage = 'Ready';
          }
          return {
            environmentId: A,
            bundled: structuredClone(window.__bundled),
            server: structuredClone(window.__serverUpdate),
            migration: structuredClone(window.__migration),
            updateAvailable: window.__serverUpdate.currentRelease !== window.__bundled.id,
            legacySigning: legacyOnly,
          };
        }
        if (command === 'server_update_migrate') {
          window.__legacyUpdateOnly = false;
          sessionStorage.removeItem('__legacyUpdateOnly');
          window.__serverUpdate = {
            ...window.__serverUpdate,
            updaterReady: true,
            state: 'succeeded',
            stage: `Updated to ${window.__bundled.id}`,
            previousRelease: window.__serverUpdate.currentRelease,
            currentRelease: window.__bundled.id,
            error: null,
            logTail: null,
          };
          return { ok: true, migrated: true, applied: true, currentRelease: window.__bundled.id };
        }
        if (command === 'server_update_apply') {
          window.__legacyUpdateOnly = false;
          sessionStorage.removeItem('__legacyUpdateOnly');
          window.__serverUpdate = {
            ...window.__serverUpdate,
            state: 'succeeded',
            stage: `Updated to ${window.__bundled.id}`,
            previousRelease: window.__serverUpdate.currentRelease,
            currentRelease: window.__bundled.id,
            error: null,
            logTail: null,
          };
          return { ok: true, started: true, releaseId: window.__bundled.id };
        }
        if (command === 'server_update_rollback') {
          const prev = window.__serverUpdate.previousRelease;
          window.__serverUpdate = {
            ...window.__serverUpdate,
            state: 'succeeded',
            stage: `Rolled back to ${prev}`,
            previousRelease: window.__serverUpdate.currentRelease,
            currentRelease: prev,
            error: null,
            logTail: null,
          };
          return { ok: true, started: true };
        }
        return {};
      },
    };
  }, { A });

  const url = `http://127.0.0.1:${server.address().port}/#settings/servers/${A}/runtime`;
  await page.goto(url);

  // 1a. Pre-migration server without saved SSH binding shows CLI fallback command.
  await page.getByText('One-time updater migration needed').waitFor({ timeout: 10_000 });
  await page.getByText('npm run migrate:updater --').waitFor();

  // 1b. Pre-migration server with saved SSH binding shows 1-click Migrate & update server button!
  await page.evaluate(() => {
    window.__migration = { available: true, target: 'ubuntu@10.0.0.5:22', needsPassword: true };
  });
  await page.getByRole('button', { name: 'Check for server updates' }).click();
  await page.getByRole('button', { name: 'Migrate & update server' }).click();
  await page.getByText('Your server is up to date').waitFor({ timeout: 10_000 });
  const migrates = await page.evaluate(() => window.__calls.filter(c => c.command === 'server_update_migrate').length);
  assert.equal(migrates, 1, 'Clicking Migrate & update server invokes server_update_migrate once');

  // 2. When a newer release is bundled on a migrated server, 1 click on Update server applies it!
  await page.evaluate(() => {
    window.__serverUpdate.currentRelease = 'host-' + 'a'.repeat(20);
    window.__serverUpdate.previousRelease = null;
    window.__serverUpdate.state = 'idle';
    window.__serverUpdate.stage = 'Ready';
  });
  await page.getByRole('button', { name: 'Check for server updates' }).click();
  await page.getByText('Server update available').waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Update server' }).click();
  await page.getByText('Your server is up to date').waitFor({ timeout: 10_000 });
  const applies = await page.evaluate(() => window.__calls.filter(c => c.command === 'server_update_apply').length);
  assert.equal(applies, 1, 'Clicking Update server invokes server_update_apply once');

  // 3. Rollback button appears and invokes server_update_rollback.
  await page.getByRole('button', { name: 'Roll back' }).click();
  await page.waitForFunction(() => window.__calls.some(c => c.command === 'server_update_rollback'), null, { timeout: 10_000 });

  // 4. Rolled-back failure shows real server error + journalctl logs.
  await page.evaluate(() => {
    window.__serverUpdate.state = 'rolled_back';
    window.__serverUpdate.error = 'Health verification failed: port 4518 unreachable';
    window.__serverUpdate.logTail = 'Nov 24 23:00 outpost-coord: ReferenceError: boom';
  });
  await page.getByRole('button', { name: 'Check for server updates' }).click();
  await page.getByText('Update rolled back automatically').waitFor({ timeout: 10_000 });
  await page.getByText('Health verification failed: port 4518 unreachable').first().waitFor();
  await page.getByText('Server logs (journalctl)').click();
  await page.getByText('ReferenceError: boom').waitFor();

  // 5. Legacy-signing server shows Update server banner, allows pushing update while disconnected, and reconnects.
  await page.evaluate(() => {
    sessionStorage.setItem('__legacyUpdateOnly', '1');
    localStorage.removeItem('outpost.workingLocation.v1');
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByText('Server update required: this server still uses legacy request signing.').waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Update server' }).click();
  await page.getByRole('heading', { name: 'Server update required' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByRole('button', { name: 'Roll back' }).count(), 0, 'Rollback is hidden while server is in legacy update-only mode');
  await page.getByRole('button', { name: 'Update server' }).click();
  await page.getByText('Your server is up to date').waitFor({ timeout: 10_000 });
  await page.locator('.settings-header-actions').getByText('Connected', { exact: true }).waitFor({ timeout: 10_000 });

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('Server update v2 UI flow: all 5 scenarios passed.');
} finally {
  await browser.close();
  server.close();
}
