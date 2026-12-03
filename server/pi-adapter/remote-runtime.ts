import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Ledger } from '../core/ledger.js';
import { digest, requireThat, Fault } from '../core/contracts.js';
import { Gate } from '../policy/trust.js';
import { LiveFeed } from '../gateway/live.js';
import type { Task } from '../tasks/tasks.js';
import { runtimeConfig } from '../pi-management/runtime-config.js';
import { ManagementError, managementError, ModelRef } from '../pi-management/contracts.js';
import { Projection, RunPoll, RunStatus, type ActionImage } from '../pi-worker/contracts.js';
import type { EphemeralVisionFrame } from '../browser/sessions.js';
import { interruptedSubagent } from './subagent-contract.js';
import { WorkerClient } from '../pi-worker/client.js';
import { outpostSystemPrompt } from './system-prompt.js';

// Keep the poll envelope/actions strict; child display frames are validated separately.
const ObservedRunPoll = RunPoll.extend({ projections: z.array(z.unknown()).max(64) });
const ChildDisplay = z.object({ kind: z.literal('subagent_run') });
const ChildIdentity = z.object({ id: z.string(), data: z.object({
  taskId: z.string(), parentSessionId: z.string(), parentCallId: z.string(), parentToolId: z.string(),
}) });

export type RemoteRuntimeState = 'idle' | 'running' | 'settling' | 'needs_attention';

export class RemotePiRuntime {
  private current: { taskId: string; runId: string; model: ModelRef; cancelled: boolean; abortController: AbortController } | undefined;
  private starting = false;
  private startAbortRequested = false;
  private needsAttention = false;
  private attentionRunId: string | undefined;
  private abortInFlight: { runId: string; promise: Promise<void> } | undefined;
  private async waitForWorkerSettle(runId: string, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    try {
      for (let attempt = 0; attempt < 100 && Date.now() < deadline; attempt++) {
        const poll = ObservedRunPoll.parse(await this.worker.request({ type: 'run.poll', runId, after: 0 }));
        requireThat(poll.runId === runId, 'worker_run_mismatch');
        if (poll.needsAttention) return false;
        if (poll.settled === true) return true;
        if (poll.settled === undefined) return false;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } catch { /* Fall back to settleAbort on transport or validation errors. */ }
    return false;
  }
  private saveSession(taskId: string, poll: z.infer<typeof ObservedRunPoll>) {
    if (!poll.session) return;
    const saved = this.db.get('pi_session', taskId);
    if (saved?.data.workerRunId === poll.runId && saved.data.sessionId === poll.session.id) return;
    this.db.put('pi_session', taskId, saved?.revision ?? 0, { file: poll.session.file, sessionId: poll.session.id,
      adapterVersion: 2, workerRunId: poll.runId, provider: poll.model.providerId, model: poll.model.modelId });
  }
  private settleAbort(taskId: string, runId: string): Promise<void> {
    if (this.abortInFlight?.runId === runId) return this.abortInFlight.promise;
    const promise = (async () => {
      this.needsAttention = true;
      this.attentionRunId = runId;
      try {
        await this.worker.request({ type: 'run.abort', runId });
        const deadline = Date.now() + 5000;
        for (let attempt = 0; attempt < 100 && Date.now() < deadline; attempt++) {
          const poll = ObservedRunPoll.parse(await this.worker.request({ type: 'run.poll', runId, after: 0 }));
          requireThat(poll.runId === runId && poll.taskId === taskId, 'worker_run_mismatch');
          this.saveSession(taskId, poll);
          if (poll.needsAttention) return;
          if (poll.settled === true) {
            this.needsAttention = false;
            this.attentionRunId = undefined;
            return;
          }
          if (poll.settled === undefined) return; // Older workers cannot attest native cleanup.
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      } catch { /* Keep the mode-change fence until native cleanup can be established. */ }
    })().finally(() => {
      if (this.abortInFlight?.promise === promise) this.abortInFlight = undefined;
    });
    this.abortInFlight = { runId, promise };
    return promise;
  }
  constructor(
    private db: Ledger,
    private gate: Gate,
    private worker: WorkerClient,
    private live: LiveFeed,
    private consumeVision?: (taskId: string, observation?: number) => EphemeralVisionFrame | null,
  ) {}
  state(taskId: string): RemoteRuntimeState {
    if (this.current?.taskId === taskId) {
      return this.current.cancelled || this.abortInFlight ? 'settling' : 'running';
    }
    if (this.starting || this.abortInFlight) return 'settling';
    if (this.needsAttention) return 'needs_attention';
    return 'idle';
  }
  isRunning(taskId: string) { return this.state(taskId) === 'running'; }
  isActive(taskId: string) { return this.state(taskId) !== 'idle'; }
  canSteer(model?: ModelRef) {
    if (!this.current || this.current.cancelled) return false;
    return !model || (this.current.model.providerId === model.providerId && this.current.model.modelId === model.modelId);
  }
  /** Reconcile needsAttention against the remote worker; clears the fence once idle is confirmed. */
  async probe(taskId?: string): Promise<boolean> {
    if (this.abortInFlight) await this.abortInFlight.promise;
    if (!this.needsAttention) return !this.current;
    if (this.current && (!taskId || this.current.taskId === taskId)) return false;
    const runId = this.attentionRunId;
    if (runId) {
      try {
        const poll = ObservedRunPoll.parse(await this.worker.request({ type: 'run.poll', runId, after: 0 }));
        requireThat(poll.runId === runId && (!taskId || poll.taskId === taskId), 'worker_run_mismatch');
        if (poll.settled === true && !poll.needsAttention) {
          if (taskId) this.saveSession(taskId, poll);
          this.needsAttention = false;
          this.attentionRunId = undefined;
          return !this.current;
        }
        return false;
      } catch (error) {
        if (!(error instanceof ManagementError) || error.code !== 'worker_run_unavailable') {
          return false;
        }
      }
    }
    try {
      const status = RunStatus.parse(await this.worker.request({ type: 'run.status', ...(taskId ? { taskId } : {}) }));
      if (!status.needsAttention && !(taskId ? status.taskActive : status.active)) {
        this.needsAttention = false;
        this.attentionRunId = undefined;
        return !this.current;
      }
    } catch {
      // Worker unreachable or does not support run.status; fail closed.
    }
    return false;
  }
  async run(taskId: string, prompt: string, selection: ModelRef) {
    requireThat(!this.current && !this.starting, 'pi_already_running');
    this.startAbortRequested = false;
    if (this.needsAttention) {
      this.starting = true;
      try { await this.probe(taskId); }
      finally { this.starting = false; }
      if (this.startAbortRequested) {
        this.startAbortRequested = false;
        throw new Error('Pi worker run interrupted.');
      }
    }
    requireThat(!this.current && !this.needsAttention, 'pi_already_running', 'pi_already_running: previous run is still settling or needs attention');
    const model = ModelRef.parse(selection), runAbort = new AbortController(), run = { taskId, runId: randomUUID(), model, cancelled: false, abortController: runAbort };
    const taskRunId = this.db.need<Task>('task', taskId).data.runId;
    this.gate.startRuntime(taskId);
    this.current = run;
    const previous = this.db.get<{ file: string; adapterVersion?: number }>('pi_session', taskId);
    const operations = new Map<string, { fingerprint: string; done: Promise<void> }>();
    const observations = new Map<string, Projection>();
    const rejectChildDisplay = (value: unknown, sessionId: string | undefined) => {
      const identity = ChildIdentity.safeParse(value);
      if (!identity.success) return;
      const { id, data } = identity.data, known = observations.get(id);
      if (!known || data.taskId !== taskId || data.parentSessionId !== sessionId ||
        data.taskId !== known.data.taskId || data.parentSessionId !== known.data.parentSessionId ||
        data.parentCallId !== known.data.parentCallId || data.parentToolId !== known.data.parentToolId) return;
      // Reuse only previously validated content/identity, never fields from the rejected payload.
      const incomplete = { ...known, data: { ...known.data, ...interruptedSubagent(known.data) } };
      observations.set(id, incomplete);
      if (known.final) this.live.finish('subagent_run', id, incomplete.data);
      else this.live.publish('subagent_run', id, incomplete.data);
    };
    let cursor = 0;
    let cleanedUp = false;
    let workerSettled = false;
    try {
      const extensionOverrides = runtimeConfig(this.db).extensions.enabled;
      await this.worker.request({ type: 'run.start', runId: run.runId, taskId, model, prompt,
        mode: this.gate.policy(taskId).data.mode,
        systemPrompt: outpostSystemPrompt(this.gate.catalogue(), undefined, this.gate.policy(taskId).data.mode),
        ...(Object.keys(extensionOverrides).length ? { extensionOverrides } : {}),
        ...(previous?.data.file && previous.data.adapterVersion !== 1 ? { sessionFile: basename(previous.data.file) } : {}) });
      if (run.cancelled) throw new Error('Pi worker run interrupted.');
      while (true) {
        const poll = ObservedRunPoll.parse(await this.worker.request({ type: 'run.poll', runId: run.runId, after: cursor }, runAbort.signal));
        requireThat(poll.taskId === taskId && poll.runId === run.runId && poll.model.providerId === model.providerId && poll.model.modelId === model.modelId, 'worker_run_mismatch');
        const projections = poll.projections.map(value => ({ value, frame: ChildDisplay.safeParse(value).success
          ? Projection.safeParse(value).data : Projection.parse(value) }));
        this.saveSession(taskId, poll);
        for (const { value, frame } of projections) {
          if (!frame) { rejectChildDisplay(value, poll.session?.id); continue; }
          if (frame.kind === 'subagent_run') {
            if (frame.data.taskId !== taskId || !poll.session || frame.data.parentSessionId !== poll.session.id ||
              frame.data.parentToolId !== digest({ sessionId: poll.session.id, callId: frame.data.parentCallId }) ||
              frame.id !== digest({ kind: 'subagent_run', sessionId: poll.session.id, callId: frame.data.parentCallId })) {
              rejectChildDisplay(value, poll.session?.id); continue;
            }
            observations.set(frame.id, frame);
          } else requireThat(frame.data.taskId === taskId, 'worker_projection_scope');
          if (frame.final) this.live.finish(frame.kind, frame.id, frame.data);
          else this.live.publish(frame.kind, frame.id, frame.data);
        }
        cursor = poll.cursor;
        for (const action of poll.actions) {
          const fingerprint = digest(action);
          const existing = operations.get(action.callId);
          requireThat(!existing || existing.fingerprint === fingerprint, 'worker_action_conflict');
          if (existing || run.cancelled) continue;
          const done = (async () => {
            let result: unknown = null, failed = false;
            let images: ActionImage[] | undefined;
            try {
              const proposed = await this.gate.propose(taskId, action.tool, action.arguments);
              result = await this.gate.awaitDecisionAndDispatch(proposed.id, runAbort.signal);
              if (this.consumeVision && ['browser.open', 'browser.observe', 'browser.act'].includes(action.tool)) {
                const obsVal = (result as { data?: { result?: { observation?: unknown } } } | null)?.data?.result?.observation;
                const frame = this.consumeVision(taskId, typeof obsVal === 'number' ? obsVal : undefined);
                if (frame && (frame.mimeType === 'image/jpeg' || frame.mimeType === 'image/png')) {
                  images = [{ data: frame.data, mimeType: frame.mimeType }];
                }
              }
            } catch (error) {
              failed = true;
              const faultCode = error instanceof Fault ? error.code : null;
              const known = new Set([
                'unavailable_tool',
                'parallel_browser_action_blocked',
                'stale_observation',
                'unknown_browser_ref',
                'browser_control_held',
              ]);
              result = {
                code: error instanceof z.ZodError
                  ? 'invalid_tool_arguments'
                  : faultCode && known.has(faultCode)
                    ? faultCode
                    : 'coordinator_action_failed',
              };
            }
            if (!run.cancelled) await this.worker.request({
              type: 'run.action-result',
              runId: run.runId,
              callId: action.callId,
              result: z.json().parse(result),
              failed,
              ...(images ? { images } : {}),
            });
          })();
          // A delivery failure must interrupt this run, never rerun the action.
          void done.catch(() => { run.cancelled = true; void this.worker.request({ type: 'run.abort', runId: run.runId }).catch(() => {}); });
          operations.set(action.callId, { fingerprint, done });
        }
        if (poll.state === 'failed') {
          if (poll.settled === true && !poll.needsAttention) {
            workerSettled = true;
          } else if (poll.settled === false && !poll.needsAttention) {
            // Worker is already running its own failure teardown (cancel + dispose); wait for it to finish cleanly.
            workerSettled = await this.waitForWorkerSettle(run.runId, 5000);
          }
          throw new Error('Pi worker inference failed; inspect provider status.');
        }
        if (poll.state === 'cancelled' || run.cancelled) {
          if (poll.state === 'cancelled' && poll.settled === true && !poll.needsAttention && !this.abortInFlight && !this.needsAttention) {
            workerSettled = true;
          }
          throw new Error('Pi worker run interrupted.');
        }
        if (poll.state === 'finished' && !poll.hasMore) {
                  requireThat(!this.db.list('action').some(record => record.data.taskId === taskId && record.data.state === 'pending'), 'worker_finished_with_pending_action');
                  break;
                }
        await new Promise<void>(resolve => {
          if (runAbort.signal.aborted) { resolve(); return; }
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { runAbort.signal.removeEventListener('abort', onAbort); resolve(); }, 50);
          runAbort.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      await Promise.all([...operations.values()].map(value => value.done));
      if (run.cancelled) throw new Error('Pi worker run interrupted.');
      this.live.interrupt(taskId);
      this.current = undefined;
      this.gate.finishRuntime(taskId);
      cleanedUp = true;
      const task = this.db.need<Task>('task', taskId);
      if (task.data.runId === taskRunId && !['paused','cancelled','completed'].includes(task.data.state)) {
        this.db.put('task', taskId, task.revision, { ...task.data, state: 'verifying',
          blocker: 'Run finished. Review the evidence or send the next instruction.' });
      }
    } catch (error) {
      run.cancelled = true;
      runAbort.abort();
      this.gate.stop(taskId);
      if (!workerSettled) await this.settleAbort(taskId, run.runId);
      else if (this.abortInFlight) await this.abortInFlight.promise;
      throw error;
    } finally {
      const pendingOps = [...operations.values()].map(value => value.done);
      if (pendingOps.length) {
        if (run.cancelled) {
          await Promise.race([Promise.allSettled(pendingOps), new Promise<void>(resolve => setTimeout(resolve, 1500))]);
        } else {
          await Promise.allSettled(pendingOps);
        }
      }
      if (!cleanedUp) {
        this.live.interrupt(taskId);
        if (this.current === run) this.current = undefined;
        this.gate.finishRuntime(taskId);
      }
    }
  }
  async abort(taskId: string) {
    this.gate.stop(taskId);
    if (this.starting) this.startAbortRequested = true;
    if (this.current?.taskId === taskId) {
      this.current.cancelled = true;
      this.current.abortController.abort();
      await this.settleAbort(taskId, this.current.runId);
    } else if (this.needsAttention) {
      const cleared = await this.probe(taskId);
      if (!cleared && this.attentionRunId) {
        await this.settleAbort(taskId, this.attentionRunId);
      }
    }
  }
  async steer(taskId: string, text: string) {
    if (this.current?.taskId !== taskId) throw managementError('worker_not_running');
    await this.worker.request({ type: 'run.steer', runId: this.current.runId, text });
  }
}
