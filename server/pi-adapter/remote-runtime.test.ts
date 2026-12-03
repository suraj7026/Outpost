import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { Coordinator } from '../gateway/coordinator.js';
import { WorkerClient } from '../pi-worker/client.js';
import { managementError } from '../pi-management/contracts.js';
import type { WorkerRequest } from '../pi-worker/contracts.js';
import { RemotePiRuntime } from './remote-runtime.js';

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'outpost-remote-runtime-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const coordinator = new Coordinator(db, root);
  const task = coordinator.tasks.create(randomUUID(), { goal: 'Test remote recovery', profile: 'code', mode: 'full_control' });
  const gate = coordinator.gate(task.id);
  const model = { providerId: 'fixture', modelId: 'fixture-model' };
  const requests: WorkerRequest[] = [];
  let handler: (request: WorkerRequest) => Promise<unknown> = async () => ({});

  class MockWorker extends WorkerClient {
    override async request(request: WorkerRequest): Promise<unknown> {
      requests.push(request);
      return handler(request);
    }
  }
  const worker = new MockWorker('http://127.0.0.1', 'fixture-token-with-at-least-32-characters');
  const runtime = new RemotePiRuntime(db, gate, worker, coordinator.live);
  return {
    db, coordinator, task, model, requests, runtime,
    setHandler(fn: typeof handler) { handler = fn; },
    pollReply(runId: string, overrides: Record<string, unknown> = {}) {
      return {
        runId, taskId: task.id, state: 'finished', settled: true, needsAttention: false,
        session: { id: randomUUID(), file: 'parent.jsonl' }, model,
        cursor: 1, hasMore: false, projections: [], actions: [], error: null,
        ...overrides,
      };
    },
    close() {
      coordinator.live.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('Section 6: concurrent abort() and run() catch share a single abortInFlight promise', async () => {
  const f = createFixture();
  let releaseAbort!: () => void;
  const abortGate = new Promise<void>(resolve => { releaseAbort = resolve; });
  let startedRunId: string | undefined;
  let pollSeen!: () => void;
  const runActive = new Promise<void>(resolve => { pollSeen = resolve; });

  f.setHandler(async request => {
    if (request.type === 'run.start') { startedRunId = request.runId; return { runId: request.runId }; }
    if (request.type === 'run.abort') {
      await abortGate;
      return { state: 'cancelled' };
    }
    if (request.type === 'run.poll') {
      pollSeen();
      if (f.requests.some(r => r.type === 'run.abort')) {
        return f.pollReply(request.runId, { state: 'cancelled', settled: true, needsAttention: false });
      }
      return f.pollReply(request.runId, { state: 'running', settled: false });
    }
    return {};
  });

  try {
    const running = f.runtime.run(f.task.id, 'Start', f.model);
    await runActive;
    assert.ok(startedRunId);

    const abort1 = f.runtime.abort(f.task.id);
    const abort2 = f.runtime.abort(f.task.id);
    await new Promise(resolve => setTimeout(resolve, 80));
    releaseAbort();

    await Promise.all([abort1, abort2]);
    await assert.rejects(running, /interrupted/);

    const abortRequests = f.requests.filter(r => r.type === 'run.abort');
    assert.equal(abortRequests.length, 1, 'Concurrent aborts must deduplicate into one run.abort RPC');
    assert.equal(f.runtime.isActive(f.task.id), false);
  } finally { f.close(); }
});

test('Section 6: RemotePiRuntime recovers cleanly from needsAttention via probe() and abort() once worker confirms idle', async () => {
  const f = createFixture();
  let workerSettled = false;
  let workerAttention = true;

  f.setHandler(async request => {
    if (request.type === 'run.start') return { runId: request.runId };
    if (request.type === 'run.abort') return { state: 'cancelled' };
    if (request.type === 'run.poll') {
      if (!workerSettled && f.requests.some(r => r.type === 'run.abort')) {
        return f.pollReply(request.runId, { state: 'cancelled', settled: false, needsAttention: workerAttention });
      }
      if (workerSettled) {
        return f.pollReply(request.runId, { state: 'finished', settled: true, needsAttention: false });
      }
      throw new Error('transient stream error');
    }
    return {};
  });

  try {
    // Run fails -> settleAbort gets needsAttention: true -> current is cleared while needsAttention remains stuck true.
    await assert.rejects(f.runtime.run(f.task.id, 'First', f.model), /transient stream error/);
    assert.equal(f.runtime.isActive(f.task.id), true);

    // While worker still reports needsAttention, probe() stays fail-closed and run() refuses.
    assert.equal(await f.runtime.probe(f.task.id), false);
    assert.equal(f.runtime.isActive(f.task.id), true);
    await assert.rejects(f.runtime.run(f.task.id, 'Blocked', f.model), /pi_already_running/);

    // Worker finishes settling: probe() confirms idle and clears needsAttention.
    workerSettled = true;
    workerAttention = false;
    assert.equal(await f.runtime.probe(f.task.id), true);
    assert.equal(f.runtime.isActive(f.task.id), false);

    // Subsequent run succeeds cleanly!
    await f.runtime.run(f.task.id, 'Recovered', f.model);
    assert.equal(f.runtime.isActive(f.task.id), false);
  } finally { f.close(); }
});

test('Section 6: RemotePiRuntime reconciles via run.status when evicted run returns worker_run_unavailable', async () => {
  const f = createFixture();
  let phase: 'fail' | 'evicted_busy' | 'evicted_idle' = 'fail';

  f.setHandler(async request => {
    if (request.type === 'run.start') return { runId: request.runId };
    if (request.type === 'run.abort') return { state: 'cancelled' };
    if (request.type === 'run.poll') {
      if (phase === 'fail') {
        if (f.requests.some(r => r.type === 'run.abort')) {
          return f.pollReply(request.runId, { state: 'cancelled', settled: false, needsAttention: true });
        }
        throw new Error('upstream fail');
      }
      throw managementError('worker_run_unavailable');
    }
    if (request.type === 'run.status') {
      return phase === 'evicted_idle'
        ? { active: false, needsAttention: false, taskActive: false }
        : { active: true, needsAttention: false, taskActive: true };
    }
    return {};
  });

  try {
    await assert.rejects(f.runtime.run(f.task.id, 'Initial', f.model), /upstream fail/);
    assert.equal(f.runtime.isActive(f.task.id), true);

    phase = 'evicted_busy';
    assert.equal(await f.runtime.probe(f.task.id), false);
    assert.equal(f.runtime.isActive(f.task.id), true);

    // Even calling abort() when current is already cleared reconciles via probe().
    phase = 'evicted_idle';
    await f.runtime.abort(f.task.id);
    assert.equal(f.runtime.isActive(f.task.id), false);
  } finally { f.close(); }
});

test('RemotePiRuntime waits for failed worker teardown without firing a racing run.abort and allows immediate retry', async () => {
  const f = createFixture();
  let runNumber = 0;
  let failedPolls = 0;
  let observedRunningState: string | undefined;

  f.setHandler(async request => {
    if (request.type === 'run.start') {
      runNumber++;
      return { runId: request.runId };
    }
    if (request.type === 'run.poll') {
      if (runNumber === 1) {
        failedPolls++;
        if (failedPolls === 1) {
          observedRunningState = f.runtime.state(f.task.id);
          return f.pollReply(request.runId, { state: 'running', settled: false, needsAttention: false });
        }
        // Worker sets state='failed' before cancel()+dispose() completes (settled: false), then settles cleanly.
        if (failedPolls === 2) {
          return f.pollReply(request.runId, { state: 'failed', settled: false, needsAttention: false });
        }
        return f.pollReply(request.runId, { state: 'failed', settled: true, needsAttention: false });
      }
      return f.pollReply(request.runId, { state: 'finished', settled: true, needsAttention: false });
    }
    if (request.type === 'run.abort') {
      return { state: 'cancelled' };
    }
    return {};
  });

  try {
    await assert.rejects(f.runtime.run(f.task.id, 'First fail', f.model), /Pi worker inference failed/);
    assert.equal(observedRunningState, 'running');
    assert.equal(f.requests.filter(r => r.type === 'run.abort').length, 0, 'Must not send a racing run.abort while failed worker run settles cleanly');
    assert.equal(f.runtime.state(f.task.id), 'idle');
    assert.equal(f.runtime.isActive(f.task.id), false);

    // Immediate retry must succeed cleanly without pi_already_running.
    await f.runtime.run(f.task.id, 'Immediate retry', f.model);
    assert.equal(runNumber, 2);
    assert.equal(f.runtime.state(f.task.id), 'idle');
  } finally { f.close(); }
});

test('RemotePiRuntime.abort cancels a run that is still starting while awaiting probe()', async () => {
  const f = createFixture();
  let phase: 'fail' | 'probe_hold' = 'fail';
  let probeEntered!: () => void;
  const enteredProbe = new Promise<void>(resolve => { probeEntered = resolve; });
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });

  f.setHandler(async request => {
    if (request.type === 'run.start') return { runId: request.runId };
    if (request.type === 'run.abort') return { state: 'cancelled' };
    if (request.type === 'run.poll') {
      if (phase === 'fail') {
        if (f.requests.some(r => r.type === 'run.abort')) {
          return f.pollReply(request.runId, { state: 'cancelled', settled: false, needsAttention: true });
        }
        throw new Error('initial failure');
      }
      probeEntered();
      await probeGate;
      return f.pollReply(request.runId, { state: 'cancelled', settled: true, needsAttention: false });
    }
    return {};
  });

  try {
    await assert.rejects(f.runtime.run(f.task.id, 'First', f.model), /initial failure/);
    assert.equal(f.runtime.state(f.task.id), 'needs_attention');

    phase = 'probe_hold';
    const startsBefore = f.requests.filter(r => r.type === 'run.start').length;
    const secondRun = f.runtime.run(f.task.id, 'Should be aborted before start', f.model);
    await enteredProbe;
    assert.equal(f.runtime.state(f.task.id), 'settling');

    const aborting = f.runtime.abort(f.task.id);
    releaseProbe();
    await aborting;
    await assert.rejects(secondRun, /interrupted/);
    assert.equal(f.requests.filter(r => r.type === 'run.start').length, startsBefore, 'Aborted starting run must not send run.start');
    assert.equal(f.runtime.state(f.task.id), 'idle');
  } finally { f.close(); }
});
