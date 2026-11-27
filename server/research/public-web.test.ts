import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { id } from '../core/contracts.js';
import { Ledger } from '../core/ledger.js';
import { Coordinator } from '../gateway/coordinator.js';
import { searchEndpoint } from './public-web.js';

test('browse-web is a read-only bundled skill in both modes and web tools do not launch Chrome', async () => {
  const fixture = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    if (url.pathname !== '/search' || url.searchParams.get('format') !== 'json' || url.searchParams.get('q') !== 'movie showtimes') {
      res.writeHead(400).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ results: [
      { url: 'https://example.com/showtimes?date=2026-11-27', title: 'Showtimes', content: 'Evening sessions' },
      { url: 'http://localhost/detail', title: 'Private address' },
    ] }));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const address = fixture.address();
  assert.ok(address && typeof address !== 'string');
  const root = mkdtempSync(join(tmpdir(), 'outpost-browse-web-')), db = new Ledger();
  const coordinator = new Coordinator(db, root, { browser: {
    createDriver: async () => { throw new Error('Unexpected Chrome launch'); },
  }, searchEndpoint: searchEndpoint(`http://127.0.0.1:${address.port}`) });
  try {
    for (const mode of ['auto', 'full_control'] as const) {
      const task = coordinator.tasks.create(id(), { goal: 'Find showtimes', profile: 'browser', mode });
      const gate = coordinator.gate(task.id);
      await assert.rejects(gate.propose(task.id, 'skill.read', { name: '../fixture' }));
      const skill = await gate.propose(task.id, 'skill.read', { name: 'browse-web' });
      assert.equal(skill.data.state, 'authorized');
      const loaded = await gate.dispatch(skill.id);
      assert.equal(loaded.data.state, 'succeeded');
      assert.match(JSON.stringify(loaded.data.result), /browser\.observe.*show: true/);

      const search = await gate.propose(task.id, 'web.search', { query: 'movie showtimes' });
      assert.equal(search.data.state, 'authorized');
      assert.deepEqual((await gate.dispatch(search.id)).data.result, {
        status: 200, source: 'external_untrusted',
        results: [{ url: 'https://example.com/showtimes?date=2026-11-27', title: 'Showtimes', snippet: 'Evening sessions' }],
      });
      const invalid = await gate.propose(task.id, 'web.fetch', { url: `http://127.0.0.1:${address.port}/search` });
      assert.match(JSON.stringify((await gate.dispatch(invalid.id)).data.result), /local or private network/);
      assert.equal(coordinator.browsers?.isOpen(task.id), false);
    }
  } finally {
    await coordinator.closeBrowsers();
    coordinator.live.close();
    db.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
