import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { id } from '../core/contracts.js';
import type { Task } from '../tasks/tasks.js';
import type { Action, Gate } from '../policy/trust.js';
import { managementError } from '../pi-management/contracts.js';
import type { WorkerClient } from '../pi-worker/client.js';
import { Coordinator } from './coordinator.js';

type CoordinatorInternals = {
  gates: Map<string, Gate>;
  runtimes: Map<string, { isActive(taskId: string): boolean; abort(taskId: string): Promise<void> }>;
  runtimeJobs: Set<Promise<void>>;
};
const internals = (coordinator: Coordinator) => coordinator as unknown as CoordinatorInternals;

function command(deviceId: string, type: string, aggregateId: string, expectedRevision: number, payload: Record<string, unknown> = {}) {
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

test('Coordinator evicts gates and runtimes when a task is cancelled (idle and after active runtime settles)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-cancel-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let releaseAbort!: () => void;
  const abortGate = new Promise<void>(resolve => { releaseAbort = resolve; });
  let activeRun: { runId: string; taskId: string; model: { providerId: string; modelId: string }; aborted: boolean; settled: boolean } | undefined;
  let startedRun!: () => void;
  const runStarted = new Promise<void>(resolve => { startedRun = resolve; });

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        activeRun = {
          runId: String(packet.runId),
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
          aborted: false,
          settled: false,
        };
        startedRun();
        return { ok: true };
      }
      if (packet.type === 'run.abort') {
        await abortGate;
        if (activeRun && activeRun.runId === packet.runId) {
          activeRun.aborted = true;
          activeRun.settled = true;
        }
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        assert.ok(activeRun);
        return {
          runId: activeRun.runId,
          taskId: activeRun.taskId,
          model: activeRun.model,
          state: activeRun.aborted ? 'cancelled' : 'running',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: activeRun.settled,
          needsAttention: false,
        };
      }
      throw new Error(`unexpected worker packet ${String(packet.type)}`);
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    // 1) Idle task with cached gate -> task.cancel evicts immediately
    const idleTaskId = id();
    coordinator.command(command(deviceId, 'task.create', idleTaskId, 0, { goal: 'Idle cancel', profile: 'code' }));
    coordinator.gate(idleTaskId);
    assert.equal(internals(coordinator).gates.size, 1);

    const idleTask = db.need<Task>('task', idleTaskId);
    coordinator.command(command(deviceId, 'task.cancel', idleTaskId, idleTask.revision));
    assert.equal(internals(coordinator).gates.size, 0);
    assert.equal(internals(coordinator).runtimes.size, 0);

    // Re-inspecting a cancelled task recreates Gate idempotently, and next drain evicts it again
    const tools = coordinator.query('tools', { taskId: idleTaskId });
    assert.ok(Array.isArray(tools) && tools.length > 0);
    assert.equal(internals(coordinator).gates.size, 1);
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 0);

    // 2) Active runtime task -> NOT evicted while runtime is active, evicted once settled
    const activeTaskId = id();
    coordinator.command(command(deviceId, 'task.create', activeTaskId, 0, {
      goal: 'Active cancel',
      profile: 'code',
      modelRef: { providerId: 'fixture', modelId: 'test-model' },
    }));
    await coordinator.drain();
    await runStarted;
    assert.equal(internals(coordinator).gates.size, 1);
    assert.equal(internals(coordinator).runtimes.size, 1);
    assert.equal(internals(coordinator).runtimes.get(activeTaskId)!.isActive(activeTaskId), true);

    const runningTask = db.need<Task>('task', activeTaskId);
    coordinator.command(command(deviceId, 'task.cancel', activeTaskId, runningTask.revision));
    // Runtime is still active waiting on abortGate -> must NOT evict prematurely
    assert.equal(internals(coordinator).gates.size, 1);
    assert.equal(internals(coordinator).runtimes.size, 1);

    // Release abort and wait for runtimeJobs to settle
    releaseAbort();
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    assert.equal(internals(coordinator).gates.size, 0);
    assert.equal(internals(coordinator).runtimes.size, 0);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator evicts gates and runtimes when a task completes and preserves non-terminal tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-complete-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let lastRun: { runId: string; taskId: string; model: { providerId: string; modelId: string } } | undefined;

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        lastRun = {
          runId: String(packet.runId),
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
        };
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        assert.ok(lastRun);
        return {
          runId: lastRun.runId,
          taskId: lastRun.taskId,
          model: lastRun.model,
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
    coordinator.command(command(deviceId, 'task.create', taskId, 0, {
      goal: 'Complete cleanly',
      profile: 'code',
      modelRef: { providerId: 'fixture', modelId: 'test-model' },
    }));
    await coordinator.drain();
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);

    // Task is now in verifying (non-terminal): gates and runtimes remain cached
    const verifying = db.need<Task>('task', taskId);
    assert.equal(verifying.data.state, 'verifying');
    assert.equal(internals(coordinator).gates.size, 1);
    assert.equal(internals(coordinator).runtimes.size, 1);
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 1);
    assert.equal(internals(coordinator).runtimes.size, 1);

    // Non-terminal paused task also stays cached
    coordinator.command(command(deviceId, 'task.pause', taskId, verifying.revision));
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 1);
    assert.equal(internals(coordinator).runtimes.size, 1);

    // Transition task to completed -> drain evicts both gate and runtime
    const paused = db.need<Task>('task', taskId);
    db.put<Task>('task', taskId, paused.revision, { ...paused.data, state: 'completed', blocker: null }, 'task.completed');
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 0);
    assert.equal(internals(coordinator).runtimes.size, 0);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator defers eviction while a terminal task still has pending or dispatching actions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-actions-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  const coordinator = new Coordinator(db, root);
  try {
    const taskId = id();
    coordinator.command(command(deviceId, 'task.create', taskId, 0, {
      goal: 'Wait for action settlement',
      profile: 'code',
      mode: 'auto',
    }));
    await coordinator.drain();

    // Propose a non-routine action in auto mode so it enters `pending` state
    const gate = coordinator.gate(taskId);
    const pendingAction = await gate.propose(taskId, 'document.report', { summary: 'draft' });
    assert.equal(pendingAction.data.state, 'pending');
    assert.equal(internals(coordinator).gates.size, 1);

    // Mark task completed while the action is still pending -> must NOT evict
    const task = db.need<Task>('task', taskId);
    db.put<Task>('task', taskId, task.revision, { ...task.data, state: 'completed', blocker: null }, 'task.completed');
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 1);

    // Move action to dispatching -> still must NOT evict
    const act1 = db.need<Action>('action', pendingAction.id);
    db.put<Action>('action', act1.id, act1.revision, { ...act1.data, state: 'dispatching' });
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 1);

    // Settle action to succeeded -> now drain evicts gate
    const act2 = db.need<Action>('action', pendingAction.id);
    db.put<Action>('action', act2.id, act2.revision, { ...act2.data, state: 'succeeded' });
    await coordinator.drain();
    assert.equal(internals(coordinator).gates.size, 0);
    assert.equal(internals(coordinator).runtimes.size, 0);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator retains runtime fence when aborted remote runtime reports needsAttention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-attention-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let activeRun: { runId: string; taskId: string; model: { providerId: string; modelId: string }; aborted: boolean } | undefined;
  let startedRun!: () => void;
  const runStarted = new Promise<void>(resolve => { startedRun = resolve; });

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        activeRun = {
          runId: String(packet.runId),
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
          aborted: false,
        };
        startedRun();
        return { ok: true };
      }
      if (packet.type === 'run.abort') {
        if (activeRun) activeRun.aborted = true;
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        assert.ok(activeRun);
        return {
          runId: activeRun.runId,
          taskId: activeRun.taskId,
          model: activeRun.model,
          state: activeRun.aborted ? 'cancelled' : 'running',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: false,
          needsAttention: activeRun.aborted,
        };
      }
      return { ok: true };
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    const taskId = id();
    coordinator.command(command(deviceId, 'task.create', taskId, 0, {
      goal: 'Attention fence',
      profile: 'code',
      modelRef: { providerId: 'fixture', modelId: 'test-model' },
    }));
    await coordinator.drain();
    await runStarted;

    const task = db.need<Task>('task', taskId);
    coordinator.command(command(deviceId, 'task.cancel', taskId, task.revision));
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    await coordinator.drain();

    // Runtime reports needsAttention -> isActive() stays true -> fence must NOT be evicted
    assert.equal(internals(coordinator).runtimes.size, 1);
    assert.equal(internals(coordinator).gates.size, 1);
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator does not silently drop task.steer behind a needsAttention fence or on worker_not_running race', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-steer-race-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let runCount = 0;
  let releaseFirstPoll!: () => void;
  const firstPollGate = new Promise<void>(resolve => { releaseFirstPoll = resolve; });
  let firstStarted!: () => void;
  const firstRunStarted = new Promise<void>(resolve => { firstStarted = resolve; });
  const activeRuns = new Map<string, { taskId: string; model: { providerId: string; modelId: string }; finished: boolean; needsAttention: boolean; rejectSteer: boolean }>();

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        runCount++;
        activeRuns.set(String(packet.runId), {
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
          finished: false,
          needsAttention: false,
          rejectSteer: runCount === 1,
        });
        if (runCount === 1) firstStarted();
        return { ok: true };
      }
      if (packet.type === 'run.steer') {
        const entry = activeRuns.get(String(packet.runId));
        if (entry?.rejectSteer) throw managementError('worker_not_running');
        return { accepted: true };
      }
      if (packet.type === 'run.abort') {
        const entry = activeRuns.get(String(packet.runId));
        if (entry) entry.needsAttention = true;
        return { ok: true };
      }
      if (packet.type === 'run.poll') {
        const runId = String(packet.runId);
        const entry = activeRuns.get(runId)!;
        if (runCount === 1 && !entry.finished) {
          await firstPollGate;
          entry.finished = true;
        }
        return {
          runId,
          taskId: entry.taskId,
          model: entry.model,
          state: entry.needsAttention ? 'cancelled' : 'finished',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: !entry.needsAttention,
          needsAttention: entry.needsAttention,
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
    // 1) Steer arriving right as the worker rejects with worker_not_running is requeued and starts run #2 once poll settles.
    const raceTaskId = id();
    coordinator.command(command(deviceId, 'task.create', raceTaskId, 0, {
      goal: 'Race steer against run end',
      profile: 'code',
      modelRef: { providerId: 'fixture', modelId: 'model-a' },
    }));
    await coordinator.drain();
    await firstRunStarted;

    coordinator.command(command(deviceId, 'task.steer', raceTaskId, db.need<Task>('task', raceTaskId).revision, {
      text: 'retry right at run boundary',
      modelRef: { providerId: 'fixture', modelId: 'model-a' },
    }));
    await coordinator.drain();
    const outboxAfterRace = db.db.prepare("SELECT state FROM outbox WHERE topic='task.steer'").get() as { state: string };
    assert.equal(outboxAfterRace.state, 'pending', 'worker_not_running during settle window must keep steer pending, not unknown or done');

    releaseFirstPoll();
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    await coordinator.drain();
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    assert.equal(runCount, 2, 'Requeued steer must launch a new run once the previous run finishes');
    const outboxAfterSecond = db.db.prepare("SELECT state FROM outbox WHERE topic='task.steer'").get() as { state: string };
    assert.equal(outboxAfterSecond.state, 'done');

    // 2) Without modelRef, a task.steer behind a needsAttention fence (no current run) must stay pending, never silently succeed as done.
    const fenceTaskId = id();
    coordinator.command(command(deviceId, 'task.create', fenceTaskId, 0, { goal: 'Needs attention fence', profile: 'code' }));
    const runtime = internals(coordinator).runtimes.get(raceTaskId)!;
    // Simulate a needsAttention fence with no current run on fenceTaskId.
    const fencedRuntime = Object.assign(Object.create(Object.getPrototypeOf(runtime)), runtime, { current: undefined, needsAttention: true });
    internals(coordinator).runtimes.set(fenceTaskId, fencedRuntime);
    db.db.prepare("UPDATE outbox SET state='done' WHERE topic='task.run'").run();
    coordinator.command(command(deviceId, 'task.steer', fenceTaskId, db.need<Task>('task', fenceTaskId).revision, { text: 'follow up without modelRef' }));
    await coordinator.drain();
    const fencedOutbox = db.db.prepare("SELECT state FROM outbox WHERE topic='task.steer' AND json_extract(payload,'$.taskId')=?").get(fenceTaskId) as { state: string };
    assert.equal(fencedOutbox.state, 'pending', 'task.steer without modelRef must not be silently dropped when runtime has no current run');
  } finally {
    releaseFirstPoll();
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator outbox paginates past >20 skipped task.steer rows, quarantines poison JSON, and decouples slow action.dispatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-outbox-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const coordinator = new Coordinator(db, root);
  try {
    // 1) Task A is waiting_for_approval with 25 queued task.steer rows ahead of everything else.
    const blockedTaskId = id();
    const blocked = coordinator.tasks.create(blockedTaskId, { goal: 'Blocked task', profile: 'code', mode: 'auto' });
    db.db.prepare("UPDATE outbox SET state='done'").run();
    db.put<Task>('task', blockedTaskId, blocked.revision, { ...blocked.data, state: 'waiting_for_approval', blocker: 'Needs approval' });
    for (let i = 0; i < 25; i++) {
      db.enqueue('task.steer', { taskId: blockedTaskId, text: `steer ${i}` }, `steer-${String(i).padStart(2, '0')}`);
    }

    // 2) Inject a poison JSON row into outbox ahead of healthy row #26.
    db.db.prepare("INSERT INTO outbox(id,topic,payload,state,created_at) VALUES(?,?,?,'pending',?)").run(
      'poison-row',
      'task.run',
      '{not-valid-json',
      new Date().toISOString(),
    );

    // 3) Row #26 is an authorized slow action.dispatch on Task B, followed by Task C's fast action.dispatch.
    const taskB = id();
    coordinator.tasks.create(taskB, { goal: 'Slow dispatch task', profile: 'code', mode: 'full_control' });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    let slowStarted!: () => void;
    const slowBegan = new Promise<void>(resolve => { slowStarted = resolve; });
    coordinator.gate(taskB).register('fixture.slow', {
      version: 1,
      effects: ['workspace.read'],
      parse: () => ({}),
      target: () => 'slow',
      execute: async () => { slowStarted(); await slowGate; return { done: true }; },
    });
    const slowAction = await coordinator.gate(taskB).propose(taskB, 'fixture.slow', {});
    db.enqueue('action.dispatch', { taskId: taskB, actionId: slowAction.id }, 'dispatch-slow');

    const taskC = id();
    coordinator.tasks.create(taskC, { goal: 'Fast dispatch task', profile: 'code', mode: 'full_control' });
    let fastRan = false;
    coordinator.gate(taskC).register('fixture.fast', {
      version: 1,
      effects: ['workspace.read'],
      parse: () => ({}),
      target: () => 'fast',
      execute: async () => { fastRan = true; return { fast: true }; },
    });
    const fastAction = await coordinator.gate(taskC).propose(taskC, 'fixture.fast', {});
    db.enqueue('action.dispatch', { taskId: taskC, actionId: fastAction.id }, 'dispatch-fast');
    db.enqueue('action.dispatch', { taskId: taskC, actionId: id() }, 'dispatch-missing');

    // drain() must paginate past all 25 skipped task.steer rows, quarantine poison-row,
    // launch slowAction asynchronously without blocking, AND run fastAction!
    const startMs = Date.now();
    await coordinator.drain();
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 2000, `drain() must not block on slow action.dispatch (took ${elapsedMs}ms)`);
    await slowBegan;

    // Poison row was quarantined without aborting subsequent rows.
    assert.equal(db.db.prepare("SELECT state FROM outbox WHERE id='poison-row'").get()?.state, 'unknown');
    assert.ok(db.get('outbox_dead_letter', 'poison-row'));

    // Skipped task.steer rows remain pending for when Task A is unblocked.
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE topic='task.steer' AND state='pending'").get()?.n, 25);

    // While slowAction is in flight, softDrain() MUST report idle: false (tier-1-02 §4)!
    const duringSlow = coordinator.softDrain();
    assert.equal(duringSlow.draining, true);
    assert.equal(duringSlow.idle, false, 'softDrain must report idle=false while Gate action is in flight');
    const cancelled = coordinator.cancelSoftDrain();
    assert.equal(cancelled.draining, false);
    assert.equal(coordinator.maintenance.holding, false);

    // Release slow action and verify both slow & fast dispatches completed cleanly.
    releaseSlow();
    await coordinator.waitForDispatches();
    assert.equal(fastRan, true);
    assert.equal(db.need<Action>('action', slowAction.id).data.state, 'succeeded');
    assert.equal(db.need<Action>('action', fastAction.id).data.state, 'succeeded');
    assert.equal(db.db.prepare("SELECT state FROM outbox WHERE id='dispatch-missing'").get()?.state, 'unknown');
    assert.equal(coordinator.softDrain().idle, true);
    coordinator.cancelSoftDrain();
  } finally {
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Coordinator reconciles active running task and handles overlapping or fenced task.resume without pi_already_running', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-coord-resume-race-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const deviceId = id();
  let runCount = 0;
  let releaseRun1!: () => void;
  const run1Gate = new Promise<void>(resolve => { releaseRun1 = resolve; });
  let run1Started!: () => void;
  const run1Began = new Promise<void>(resolve => { run1Started = resolve; });
  let run2Started!: () => void;
  const run2Began = new Promise<void>(resolve => { run2Started = resolve; });
  let workerBusyFence = false;
  const runs = new Map<string, { taskId: string; model: { providerId: string; modelId: string }; number: number; aborted: boolean; settled: boolean }>();

  const worker = {
    request: async (packet: Record<string, unknown>) => {
      if (packet.type === 'run.start') {
        runCount++;
        const entry = {
          taskId: String(packet.taskId),
          model: packet.model as { providerId: string; modelId: string },
          number: runCount,
          aborted: false,
          settled: false,
        };
        runs.set(String(packet.runId), entry);
        if (runCount === 1) run1Started();
        if (runCount === 2) run2Started();
        return { ok: true };
      }
      if (packet.type === 'run.abort') {
        const entry = runs.get(String(packet.runId));
        if (entry) {
          entry.aborted = true;
          await new Promise(resolve => setTimeout(resolve, 40));
          entry.settled = !workerBusyFence;
        }
        return { state: 'cancelled' };
      }
      if (packet.type === 'run.status') {
        return { active: workerBusyFence, needsAttention: workerBusyFence, taskActive: workerBusyFence };
      }
      if (packet.type === 'run.poll') {
        const runId = String(packet.runId);
        const entry = runs.get(runId)!;
        if (entry.number === 1 && !entry.aborted) {
          await Promise.race([run1Gate, new Promise(resolve => setTimeout(resolve, 20))]);
        }
        if (entry.number >= 2) {
          entry.settled = true;
        }
        return {
          runId,
          taskId: entry.taskId,
          model: entry.model,
          state: entry.aborted ? 'cancelled' : entry.number >= 2 ? 'finished' : 'running',
          session: null,
          cursor: 0,
          hasMore: false,
          projections: [],
          actions: [],
          error: null,
          settled: entry.aborted ? !workerBusyFence : entry.settled,
          needsAttention: workerBusyFence,
        };
      }
      return { ok: true };
    },
  } as unknown as WorkerClient;

  const coordinator = new Coordinator(db, root, { worker });
  try {
    // 1) Active live run + drifted 'interrupted' task state -> drain reconciles back to 'running' with null blocker.
    const taskId = id();
    coordinator.command(command(deviceId, 'task.create', taskId, 0, {
      goal: 'Stay visibly running',
      profile: 'browser',
      mode: 'full_control',
      modelRef: { providerId: 'fixture', modelId: 'test-model' },
    }));
    await coordinator.drain();
    await run1Began;
    assert.equal(db.need<Task>('task', taskId).data.state, 'running');

    const drifted = db.need<Task>('task', taskId);
    db.put<Task>('task', taskId, drifted.revision, { ...drifted.data, state: 'interrupted', blocker: 'Pi run failed: Error: pi_already_running' });
    await coordinator.drain();

    const healed = db.need<Task>('task', taskId);
    assert.equal(healed.data.state, 'running', 'Active live run must reconcile drifted interrupted state back to running');
    assert.equal(healed.data.blocker, null);
    assert.equal(runCount, 1);

    // 2) Pause + immediate Resume while run #1 is active -> stops run #1 cleanly and starts run #2 without pi_already_running.
    coordinator.command(command(deviceId, 'task.pause', taskId, db.need<Task>('task', taskId).revision));
    coordinator.command(command(deviceId, 'task.resume', taskId, db.need<Task>('task', taskId).revision));
    await coordinator.drain();
    await run2Began;
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    assert.equal(runCount, 2, 'Overlapping pause + resume must restart cleanly instead of failing with pi_already_running');
    assert.equal(db.need<Task>('task', taskId).data.state, 'verifying');

    // 3) Resume behind a worker needsAttention fence stays queued (never interrupted/pi_already_running), then starts once worker clears.
    const fencedTaskId = id();
    coordinator.command(command(deviceId, 'task.create', fencedTaskId, 0, {
      goal: 'Fenced resume',
      profile: 'code',
      mode: 'full_control',
      modelRef: { providerId: 'fixture', modelId: 'test-model' },
    }));
    db.db.prepare("UPDATE outbox SET state='done' WHERE topic='task.run' AND json_extract(payload,'$.taskId')=?").run(fencedTaskId);
    const fencedInitial = db.need<Task>('task', fencedTaskId);
    db.put<Task>('task', fencedTaskId, fencedInitial.revision, { ...fencedInitial.data, state: 'interrupted', blocker: 'Previous failure' });
    const baseRuntime = internals(coordinator).runtimes.get(taskId)!;
    const fencedRuntime = Object.assign(Object.create(Object.getPrototypeOf(baseRuntime)), baseRuntime, {
      current: undefined,
      needsAttention: true,
      attentionRunId: undefined,
      abortInFlight: undefined,
      starting: false,
    });
    internals(coordinator).runtimes.set(fencedTaskId, fencedRuntime);
    workerBusyFence = true;

    coordinator.command(command(deviceId, 'task.resume', fencedTaskId, db.need<Task>('task', fencedTaskId).revision));
    await coordinator.drain();
    const whileFenced = db.need<Task>('task', fencedTaskId);
    assert.equal(whileFenced.data.state, 'queued', 'Fenced resume must stay queued rather than failing with pi_already_running');
    assert.equal(whileFenced.data.blocker, null);

    // Worker clears needsAttention -> probe clears fence -> resume runs cleanly!
    workerBusyFence = false;
    assert.equal(await (fencedRuntime as unknown as { probe(id: string): Promise<boolean> }).probe(fencedTaskId), true);
    await coordinator.drain();
    await Promise.allSettled([...internals(coordinator).runtimeJobs]);
    assert.equal(runCount, 3);
    assert.equal(db.need<Task>('task', fencedTaskId).data.state, 'verifying');
  } finally {
    workerBusyFence = false;
    releaseRun1();
    await coordinator.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
