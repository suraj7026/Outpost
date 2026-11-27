import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { z } from 'zod';
import { Coordinator } from '../gateway/coordinator.js';
import { NewTask, Tasks, type Task } from './tasks.js';

test('new tasks default to auto, support explicit full_control, migrate legacy to auto and advertise exactly two modes',() => {
  const db = new Ledger(), tasks = new Tasks(db);
  try {
    for (const mode of [undefined,'ask_permission','auto','full_control']) {
      const task = tasks.create(String(mode),{ goal: 'Inspect',profile: 'operations',...(mode ? { mode } : {}) });
      assert.equal(db.need('policy',task.id).data.mode,mode === 'full_control' ? 'full_control' : 'auto');
    }
    const schema = z.toJSONSchema(NewTask);
    assert.doesNotMatch(JSON.stringify(schema),/ask_permission/);
    assert.match(JSON.stringify(schema),/\"enum\":\[\"full_control\",\"auto\"\]/);
    const before = db.cursor();
    for (const mode of ['root',null,3]) assert.throws(() => tasks.create('invalid',{ goal: 'Inspect',profile: 'operations',mode }));
    assert.equal(db.cursor(),before);
  } finally { db.close(); }
});

test('ordered instructions, exclusive execution and honest recovery across three pillars',() => {
  const db = new Ledger(), tasks = new Tasks(db);
  for (const profile of ['code','browser','operations']) {
    db.transaction(() => tasks.create(profile,{ goal: `Inspect ${profile}`,profile }));
    tasks.claim(profile,'worker'); assert.throws(() => tasks.claim(profile,'other'),/already_claimed/);
    db.transaction(() => tasks.steer(profile,2,'Keep the original files'));
    assert.throws(() => db.transaction(() => tasks.control(profile,2,'cancel')),/stale_revision/);
  }
  tasks.recover(); assert.equal(db.need('task','code').data.state,'interrupted');
  db.transaction(() => tasks.control('code',4,'cancel'));
  assert.throws(() => tasks.steer('code',5,'Resume'),/terminal_task/);
  assert.equal(db.list('message').length,6); db.close();
});

test('Tasks.recover() boots cleanly into fail-safe degraded state on expired maintenance_checkpoint instead of crash-looping', () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-expired-checkpoint-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  try {
    const tasks = new Tasks(db);
    const task = tasks.create('verifying-task', { goal: 'Mid-flight work', profile: 'code' });
    db.db.prepare("UPDATE outbox SET state='done'").run();
    db.put<Task>('task', task.id, task.revision, { ...task.data, state: 'verifying' });
    const prepared = tasks.prepareMaintenance();
    // Simulate a multi-hour outage that expired the checkpoint.
    db.put('maintenance_checkpoint', 'server', prepared.revision, { ...prepared.data, expiresAt: Date.now() - 60_000 });

    // Coordinator boot (which calls tasks.recover()) must NOT throw!
    const coordinator = new Coordinator(db, root);
    try {
      assert.equal(coordinator.dispatchEnabled, false);
      assert.equal(db.need('maintenance_checkpoint', 'server').data.state, 'expired');
      assert.equal(db.need('recovery', 'server').data.dispatchEnabled, false);
      assert.equal(db.need<Task>('task', task.id).data.state, 'interrupted');
      const notice = db.need('inbox', 'maintenance_checkpoint_expired');
      assert.equal(notice.data.state, 'pending');
      assert.equal(notice.data.category, 'recovery');

      // Repeated startup recovery is idempotent and stays safe.
      const cursor = db.cursor();
      tasks.recover();
      assert.equal(db.cursor(), cursor);
      assert.equal(db.need('recovery', 'server').data.dispatchEnabled, false);
    } finally {
      coordinator.live.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
