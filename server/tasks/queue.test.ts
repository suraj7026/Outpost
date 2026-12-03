import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import type { Task } from './tasks.js';
import { TaskQueue, type QueueItem } from './queue.js';
import { Coordinator } from '../gateway/coordinator.js';
import type { WorkerClient } from '../pi-worker/client.js';

function cmd(deviceId: string, type: string, aggregateId: string, expectedRevision: number, payload: Record<string, unknown> = {}) {
  return {
    protocolVersion: 1,
    commandId: id(),
    idempotencyKey: id(),
    deviceId,
    issuedAt: Date.now(),
    type,
    aggregateId,
    expectedRevision,
    payload,
  };
}

test('TaskQueue supports FIFO enqueue, edit, dense reorder, cancel, clear, and steering recovery', () => {
  const db = new Ledger(':memory:');
  try {
    const taskId = id();
    db.put<Task>('task', taskId, 0, {
      goal: 'Initial goal',
      profile: 'code',
      state: 'running',
      runId: id(),
      instructionSequence: 1,
      plan: [],
      evidence: [],
      blocker: null,
    });
    const queue = new TaskQueue(db);

    const a = queue.enqueue(taskId, '  First queued step  ');
    const b = queue.enqueue(taskId, 'Second queued step', { providerId: 'anthropic', modelId: 'claude-sonnet-4' });
    const c = queue.enqueue(taskId, 'Third queued step');
    assert.deepEqual(queue.list(taskId).map(item => item.data.text), [
      'First queued step',
      'Second queued step',
      'Third queued step',
    ]);

    // Move c up past b, then past a
    const c1 = queue.move(c.id, c.revision, { direction: 'up' });
    assert.deepEqual(queue.list(taskId).map(item => item.id), [a.id, c.id, b.id]);
    const c2 = queue.move(c1.id, c1.revision, { direction: 'up' });
    assert.deepEqual(queue.list(taskId).map(item => item.id), [c.id, a.id, b.id]);
    assert.ok(c2.data.position < a.data.position);

    // Trigger dense-gap rebalancing by repeatedly moving b up between c and a
    for (let i = 0; i < 16; i++) {
      const curB = db.need<QueueItem>('queue_item', b.id);
      queue.move(curB.id, curB.revision, { direction: 'up' });
      const curA = db.need<QueueItem>('queue_item', a.id);
      queue.move(curA.id, curA.revision, { direction: 'up' });
    }
    const curA = db.need<QueueItem>('queue_item', a.id);
    const afterDense = queue.list(taskId);
    assert.equal(afterDense.length, 3);
    assert.ok(afterDense[0]!.data.position < afterDense[1]!.data.position);
    assert.ok(afterDense[1]!.data.position < afterDense[2]!.data.position);

    // Edit text and modelRef
    const updatedA = queue.update(curA.id, curA.revision, {
      text: 'Edited first step',
      modelRef: { providerId: 'openai', modelId: 'gpt-5' },
    });
    assert.equal(updatedA.data.text, 'Edited first step');
    assert.deepEqual(updatedA.data.modelRef, { providerId: 'openai', modelId: 'gpt-5' });

    // Mark steering blocks edit, allows cancel, and resetSteering recovers it
    const steering = queue.markSteering(updatedA.id, updatedA.revision);
    assert.equal(steering.data.state, 'steering');
    assert.throws(() => queue.update(steering.id, steering.revision, { text: 'Nope' }), /queue_item_not_editable/);

    // Clear removes only queued items, preserving steering
    const cleared = queue.clear(taskId);
    assert.equal(cleared.length, 2);
    assert.equal(queue.list(taskId).length, 1);
    assert.equal(queue.list(taskId)[0]!.id, steering.id);

    // Recovery resets steering back to queued
    assert.equal(queue.resetSteering(), 1);
    const recovered = queue.list(taskId)[0]!;
    assert.equal(recovered.data.state, 'queued');

    // Cancelling a steering item deletes it and closes its pending queue.steer outbox row
    const steeringAgain = queue.markSteering(recovered.id, recovered.revision);
    queue.cancel(steeringAgain.id, steeringAgain.revision);
    assert.equal(queue.list(taskId).length, 0);
    assert.equal(
      db.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE topic='queue.steer' AND state='pending'").get()?.n,
      0,
    );
  } finally {
    db.close();
  }
});

test('Coordinator queues while busy, auto-pops FIFO, and restarts on queued or direct steering', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-queue-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();

  interface MockRun {
    runId: string;
    taskId: string;
    prompt: string;
    model: { providerId: string; modelId: string };
    state: 'running' | 'finished' | 'cancelled';
    settled: boolean;
  }

  const startedRuns: MockRun[] = [];
  const steeredTexts: { runId: string; text: string }[] = [];
  const runsById = new Map<string, MockRun>();
  let waitNextStart: (() => void) | undefined;
  let holdNextAbort: (() => Promise<void>) | undefined;

  const waitForRuns = (count: number) => new Promise<void>(resolve => {
    if (startedRuns.length >= count) { resolve(); return; }
    const check = () => {
      if (startedRuns.length >= count) resolve();
      else waitNextStart = check;
    };
    waitNextStart = check;
  });

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        const run: MockRun = {
          runId: String(packet.runId),
          taskId: String(packet.taskId),
          prompt: String(packet.prompt),
          model: packet.model as { providerId: string; modelId: string },
          state: 'running',
          settled: false,
        };
        startedRuns.push(run);
        runsById.set(run.runId, run);
        waitNextStart?.();
        return { ok: true };
      }
      if (packet.type === 'run.steer') {
        const run = runsById.get(String(packet.runId));
        assert.ok(run && run.state === 'running');
        steeredTexts.push({ runId: run.runId, text: String(packet.text) });
        return { accepted: true };
      }
      if (packet.type === 'run.abort') {
        const hold = holdNextAbort;
        holdNextAbort = undefined;
        if (hold) await hold();
        const run = runsById.get(String(packet.runId));
        if (run) {
          run.state = 'cancelled';
          run.settled = true;
        }
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        const run = runsById.get(String(packet.runId));
        assert.ok(run);
        return {
          runId: run.runId,
          taskId: run.taskId,
          model: run.model,
          state: run.state,
          session: { id: 'sess-1', file: 'sess-1.jsonl' },
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: run.settled,
          needsAttention: false,
        };
      }
      throw new Error(`unexpected worker packet ${String(packet.type)}`);
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    // Runtime advertises messageQueue
    const runtime = coordinator.query('runtime', {}) as Record<string, unknown>;
    assert.equal(runtime.messageQueue, true);

    const taskId = id();
    coordinator.command(cmd(deviceId, 'task.create', taskId, 0, {
      goal: 'Initial work',
      profile: 'code',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    }));
    await coordinator.drain();
    await waitForRuns(1);
    assert.equal(startedRuns[0]!.model.modelId, 'model-a');

    // 1) Enqueue 2 items while running -> neither writes a message or calls runtime.steer yet
    const q1 = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Same model steer candidate',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    })) as { kind: string; id: string; revision: number };
    const q2 = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Different model steer candidate',
      modelRef: { providerId: 'prov', modelId: 'model-b' },
    })) as { kind: string; id: string; revision: number };
    const q3 = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Queued follow-up after turn',
      modelRef: { providerId: 'prov', modelId: 'model-b' },
    })) as { kind: string; id: string; revision: number };

    assert.equal(q1.kind, 'queue_item');
    assert.equal(q2.kind, 'queue_item');
    assert.equal(q3.kind, 'queue_item');
    await coordinator.drain();
    assert.equal(steeredTexts.length, 0, 'Queued items must NOT auto-steer an active run');
    assert.equal(db.list('message').filter(m => m.data.taskId === taskId).length, 1, 'Queued items must not create chat messages until dispatched');

    // 2) Same-model explicit Steer on q1 -> stops run 1 and restarts run 2 with the new prompt
    coordinator.command(cmd(deviceId, 'task.queue.steer', q1.id, q1.revision, {}));
    await coordinator.drain();
    await waitForRuns(2);
    assert.equal(steeredTexts.length, 0, 'Steer must stop active run and restart instead of in-place run.steer');
    assert.equal(startedRuns[0]!.state, 'cancelled');
    assert.equal(startedRuns[1]!.model.modelId, 'model-a');
    assert.equal(startedRuns[1]!.prompt, 'Same model steer candidate');
    assert.equal(db.need<Task>('task', taskId).data.state, 'running');
    assert.equal(db.get('queue_item', q1.id), undefined, 'Steered item is removed from queue');

    // 3) Different-model explicit Steer on q2 -> stops run 2 without marking interrupted, starts run 3 on model-b
    coordinator.command(cmd(deviceId, 'task.queue.steer', q2.id, q2.revision, {}));
    await coordinator.drain();
    await waitForRuns(3);
    assert.equal(startedRuns[1]!.state, 'cancelled');
    assert.equal(startedRuns[2]!.model.modelId, 'model-b');
    assert.equal(startedRuns[2]!.prompt, 'Different model steer candidate');
    assert.equal(db.need<Task>('task', taskId).data.state, 'running', 'Model-switch steer must not leave task interrupted');
    assert.equal(db.get('queue_item', q2.id), undefined);
    assert.ok(db.get('queue_item', q3.id), 'Remaining queued item stays queued');

    // 4) Finish run 3 naturally -> next drain automatically pops FIFO head (q3)
    startedRuns[2]!.state = 'finished';
    startedRuns[2]!.settled = true;
    for (let i = 0; i < 40 && db.need<Task>('task', taskId).data.state !== 'verifying'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(db.need<Task>('task', taskId).data.state, 'verifying');
    await coordinator.drain();
    await waitForRuns(4);
    assert.equal(startedRuns[3]!.prompt, 'Queued follow-up after turn');
    assert.equal(db.get('queue_item', q3.id), undefined);

    // 5) Pause with a queued item, then send a new instruction directly with a different model.
    const p1 = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Held first while paused',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    })) as { id: string; revision: number };
    coordinator.command(cmd(deviceId, 'task.pause', taskId, db.need<Task>('task', taskId).revision));
    await coordinator.drain();
    for (let i = 0; i < 40 && !startedRuns[3]!.settled; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await coordinator.drain();
    assert.equal(startedRuns.length, 4, 'Queued items must stay held while paused');

    const direct = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Jump ahead from paused', delivery: 'steer',
      modelRef: { providerId: 'prov', modelId: 'model-b' },
    })) as { id: string };
    assert.equal(db.need<QueueItem>('queue_item', direct.id).data.state, 'steering');
    await coordinator.drain();
    await waitForRuns(5);
    assert.equal(startedRuns[4]!.prompt, 'Jump ahead from paused');
    assert.equal(startedRuns[4]!.model.modelId, 'model-b');
    assert.ok(db.get('queue_item', p1.id), 'Earlier paused item stays queued behind jump-ahead steer');

    // 6) Force-resume while running with a new model stops active run and restarts on new model
    coordinator.command(cmd(deviceId, 'task.resume', taskId, db.need<Task>('task', taskId).revision, {
      force: true,
      modelRef: { providerId: 'prov', modelId: 'model-c' },
    }));
    await coordinator.drain();
    await waitForRuns(6);
    assert.equal(startedRuns[4]!.state, 'cancelled');
    assert.equal(startedRuns[5]!.model.modelId, 'model-c');
    assert.equal(db.need<Task>('task', taskId).data.model, 'model-c');
    assert.match(startedRuns[5]!.prompt, /Jump ahead from paused/);

    // 7) Cancelling an in-flight steer must not launch the replacement or leave a stopped run marked running.
    const stopping = Promise.withResolvers<void>();
    const releaseAbort = Promise.withResolvers<void>();
    holdNextAbort = () => { stopping.resolve(); return releaseAbort.promise; };
    const discarded = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Discard this steering request', delivery: 'steer',
    })) as { id: string; revision: number };
    const draining = coordinator.drain();
    await stopping.promise;
    try {
      coordinator.command(cmd(deviceId, 'task.queue.cancel', discarded.id, discarded.revision));
    } finally {
      releaseAbort.resolve();
    }
    await draining;
    assert.equal(startedRuns.length, 6);
    assert.equal(db.need<Task>('task', taskId).data.state, 'paused');

    // 8) Cancelling the task deletes all remaining queued items
    coordinator.command(cmd(deviceId, 'task.cancel', taskId, db.need<Task>('task', taskId).revision));
    assert.equal(db.get('queue_item', p1.id), undefined, 'task.cancel clears remaining queued items');
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator fast-paths task.queue.enqueue directly when task is idle with empty queue', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-fastpath-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  const startedPrompts: string[] = [];
  const startedRuns = new Map<string, { taskId: string; model: { providerId: string; modelId: string } }>();

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        startedPrompts.push(String(packet.prompt));
        startedRuns.set(String(packet.runId), {
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
        });
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        const meta = startedRuns.get(String(packet.runId))!;
        return {
          runId: String(packet.runId),
          taskId: meta.taskId,
          model: meta.model,
          state: 'finished',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: true,
          needsAttention: false,
        };
      }
      return { ok: true };
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    const taskId = id();
    db.put<Task>('task', taskId, 0, {
      goal: 'Done turn',
      profile: 'code',
      provider: 'prov',
      model: 'model-a',
      state: 'verifying',
      runId: id(),
      instructionSequence: 1,
      plan: [],
      evidence: [],
      blocker: null,
    });
    db.put('policy', taskId, 0, { mode: 'full_control' });
    const result = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Direct follow-up when idle',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    })) as { kind: string };
    assert.equal(result.kind, 'task', 'Idle enqueue fast-paths to direct task dispatch');
    assert.equal(db.list('queue_item').length, 0);
    await coordinator.drain();
    assert.deepEqual(startedPrompts, ['Direct follow-up when idle']);

    // Wait for verifying, then pause and send follow-up with a switched model -> runs immediately!
    for (let i = 0; i < 40 && db.need<Task>('task', taskId).data.state !== 'verifying'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    coordinator.command(cmd(deviceId, 'task.pause', taskId, db.need<Task>('task', taskId).revision));
    await coordinator.drain();
    assert.equal(db.need<Task>('task', taskId).data.state, 'paused');

    const pausedFollowUp = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Continue with new model while paused',
      modelRef: { providerId: 'prov', modelId: 'model-b' },
    })) as unknown as { kind: string; data: Task };
    assert.equal(pausedFollowUp.kind, 'task', 'Paused task with empty queue fast-paths follow-up immediately');
    assert.equal(pausedFollowUp.data.model, 'model-b');
    await coordinator.drain();
    assert.deepEqual(startedPrompts, ['Direct follow-up when idle', 'Continue with new model while paused']);

    // Wait for verifying, pause again, and resume with a switched model (Try again / Play)
    for (let i = 0; i < 40 && db.need<Task>('task', taskId).data.state !== 'verifying'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    coordinator.command(cmd(deviceId, 'task.pause', taskId, db.need<Task>('task', taskId).revision));
    await coordinator.drain();
    const resumed = coordinator.command(cmd(deviceId, 'task.resume', taskId, db.need<Task>('task', taskId).revision, {
      modelRef: { providerId: 'prov', modelId: 'model-c' },
    })) as unknown as { data: Task };
    assert.equal(resumed.data.model, 'model-c');
    assert.equal(resumed.data.state, 'queued');
    await coordinator.drain();
    assert.equal(startedPrompts.at(-1), 'Continue with new model while paused', 'Retry preserves the last accepted follow-up even before a Pi session exists');

    for (let i = 0; i < 40 && db.need<Task>('task', taskId).data.state !== 'verifying'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    coordinator.command(cmd(deviceId, 'task.pause', taskId, db.need<Task>('task', taskId).revision));
    await coordinator.drain();
    const text = 'Resume straight from the composer';
    const send = cmd(deviceId, 'task.resume', taskId, db.need<Task>('task', taskId).revision, { text });
    coordinator.command(send);
    coordinator.command(send);
    await coordinator.drain();
    assert.equal(startedPrompts.at(-1), text);
    assert.equal(startedPrompts.filter(prompt => prompt === text).length, 1);
    assert.equal(db.list('message').filter(row => row.data.taskId === taskId && row.data.text === text).length, 1);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator reverts stuck queue.steer after bounded retries instead of spinning in steering forever', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-steer-revert-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let runStarted!: () => void;
  const started = new Promise<void>(resolve => { runStarted = resolve; });

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        runStarted();
        return { ok: true };
      }
      if (packet.type === 'run.abort') {
        return { state: 'cancelled' };
      }
      if (packet.type === 'run.poll') {
        return {
          runId: String(packet.runId),
          taskId: String(packet.taskId),
          model: { providerId: 'prov', modelId: 'model-a' },
          state: 'cancelled',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: 'native_work_needs_attention',
          settled: false,
          needsAttention: true,
        };
      }
      if (packet.type === 'run.status') {
        return { active: true, needsAttention: true, taskActive: true };
      }
      return { ok: true };
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    const taskId = id();
    coordinator.command(cmd(deviceId, 'task.create', taskId, 0, {
      goal: 'Unsettleable run',
      profile: 'code',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    }));
    await coordinator.drain();
    await started;

    const q = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Try to steer stuck run',
      modelRef: { providerId: 'prov', modelId: 'model-b' },
    })) as { id: string; revision: number };
    coordinator.command(cmd(deviceId, 'task.queue.steer', q.id, q.revision, {}));

    // Bypass retry backoff timestamps to drive through bounded retries quickly.
    const retries = (coordinator as unknown as { unsettledRetries: Map<string, { attempts: number; nextAttemptAt: number; alerted: boolean }> }).unsettledRetries;
    for (let attempt = 0; attempt < 5; attempt++) {
      for (const entry of retries.values()) entry.nextAttemptAt = 0;
      await coordinator.drain();
    }
    const item = db.need<QueueItem>('queue_item', q.id);
    assert.equal(item.data.state, 'queued', 'Queue item must revert from steering after bounded retries');
    assert.ok(item.data.error && item.data.error.includes('did not stop in time'), `Expected descriptive error, got: ${String(item.data.error)}`);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator preserves queue.steer retry backoff when gate remains active after runtime is idle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-steer-gate-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  const worker = { request: async () => ({ ok: true }) } as unknown as WorkerClient;
  const coordinator = new Coordinator(db, root, { worker });
  try {
    const taskId = id();
    db.put<Task>('task', taskId, 0, {
      goal: 'Busy gate tool',
      profile: 'code',
      provider: 'prov',
      model: 'model-a',
      state: 'running',
      runId: id(),
      instructionSequence: 1,
      plan: [],
      evidence: [],
      blocker: null,
    });
    db.put('policy', taskId, 0, { mode: 'full_control' });

    const gate = coordinator.gate(taskId);
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => { releaseTool = resolve; });
    gate.register('test.slow', {
      version: 1,
      effects: ['workspace.read'],
      parse: value => value as Record<string, never>,
      target: () => 'slow',
      execute: async () => { await toolGate; return { ok: true }; },
    });
    const proposed = await gate.propose(taskId, 'test.slow', {});
    const dispatching = gate.dispatch(proposed.id);
    assert.equal(gate.isActive(taskId), true);

    const q = coordinator.command(cmd(deviceId, 'task.queue.enqueue', taskId, 0, {
      text: 'Steer while gate tool still settling',
      modelRef: { providerId: 'prov', modelId: 'model-a' },
    })) as { id: string; revision: number };
    coordinator.command(cmd(deviceId, 'task.queue.steer', q.id, q.revision, {}));

    const retries = (coordinator as unknown as { unsettledRetries: Map<string, { attempts: number; nextAttemptAt: number; alerted: boolean }> }).unsettledRetries;
    await coordinator.drain();
    assert.equal(retries.size, 1);
    const firstAttempts = [...retries.values()][0]!.attempts;
    assert.equal(firstAttempts, 1);

    // Subsequent drain before backoff expires must NOT wipe unsettledRetries just because runtime is idle.
    await coordinator.drain();
    assert.equal(retries.size, 1);
    assert.equal([...retries.values()][0]!.attempts, 1);

    releaseTool();
    await dispatching;
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
