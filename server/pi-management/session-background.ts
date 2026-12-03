import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AgentSession, EventBus } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { managementError } from './contracts.js';

// pi-subagents 0.88.1's host protocol includes native/nested jobs, owed results and parent wakes.
// Its separate background-work API only describes providers registered by other extensions.
const registryKey = Symbol.for('@agegr/pi-web/session-liveness/v1');
type SessionIdentity = Pick<AgentSession, 'sessionId' | 'sessionFile'>;
type BackgroundSession = SessionIdentity & Pick<AgentSession, 'isIdle' | 'abort'>;
type Registration = { name: string; sessionId: string; sessionFile?: string; isActive: () => boolean };
const registrations = new Set<Registration>();
let installed = false;
export function installSessionLiveness() {
  if (installed) return;
  const globals = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const existing = globals[registryKey];
  const previous = z.object({ version: z.literal(1), register: z.custom<(entry: Registration) => () => void>(value => typeof value === 'function') }).optional().parse(existing);
  globals[registryKey] = { version: 1, register(entry: Registration) {
    if (!entry || typeof entry.name !== 'string' || typeof entry.sessionId !== 'string' || typeof entry.isActive !== 'function')
      throw managementError('native_liveness_registration_invalid');
    const release = previous?.register(entry);
    registrations.add(entry);
    return () => { registrations.delete(entry); release?.(); };
  } };
  installed = true;
}

const replySchema = z.object({ version: z.literal(1), requestId: z.string(), success: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() });
interface NativeWorkNode { id: string; state: string; children?: NativeWorkNode[] | undefined }
const workNode: z.ZodType<NativeWorkNode> = z.lazy(() => z.object({ id: z.string(), state: z.string(), children: z.array(workNode).optional() }));

const statusSchema = z.object({ fleet: z.object({ totalActive: z.number().int().nonnegative() }),
  asyncSnapshot: z.object({ runs: z.array(workNode),
    omitted: z.object({ runs: z.number(), children: z.number(), byteLimitExceeded: z.boolean() }) }) });
const startedSchema = z.object({ id: z.string(), sessionId: z.string(), pid: z.number().int().positive().optional() });
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  void promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(managementError('native_work_timeout')), Math.max(1, timeoutMs));
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Steer an active session whether streaming (queues steer) or idle in drain (starts a new turn without blocking the caller for the whole turn). */
export async function steerActiveSession(
  session: Pick<AgentSession, 'prompt'>,
  text: string,
  track?: (completion: Promise<void>) => void,
): Promise<void> {
  let resolvePreflight!: () => void;
  let rejectPreflight!: (error: unknown) => void;
  const preflight = new Promise<void>((resolve, reject) => {
    resolvePreflight = resolve;
    rejectPreflight = reject;
  });
  let settled = false;
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    if (error !== undefined) rejectPreflight(error);
    else resolvePreflight();
  };
  const tracked = session.prompt(text, {
    streamingBehavior: 'steer',
    preflightResult: () => finish(),
  }).then(
    () => { finish(); },
    error => { finish(error); throw error; },
  );
  void tracked.catch(() => {});
  track?.(tracked);
  await preflight;
}

export class SessionBackground {
  private session?: BackgroundSession;
  private released = false;
  private external?: typeof import('pi-subagents/background-work');
  private launched = new Set<string>();
  private trackedPids = new Map<string, Set<number>>();
  private unsubscribe: () => void;
  private attention = false;
  private cancelling = false;
  private cancelInFlight: Promise<boolean> | undefined;
  private pendingRequests = new Set<() => void>();
  constructor(private events: EventBus, readonly enabled: boolean,
    private inspectOwned: typeof inspectNativeSessionWork = inspectNativeSessionWork) {
    if (enabled) installSessionLiveness();
    this.unsubscribe = events.on('subagent:async-started', raw => {
      const event = startedSchema.safeParse(raw);
      if (event.success && this.identities.includes(event.data.sessionId)) {
        this.launched.add(event.data.id);
        if (event.data.pid !== undefined) this.trackPid(event.data.id, event.data.pid);
      }
    });
  }
  private get identities() { return this.session ? [this.session.sessionId, ...(this.session.sessionFile ? [this.session.sessionFile] : [])] : []; }
  attach(session: BackgroundSession) { this.session = session; }
  trackPid(runId: string, pid: number) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return;
    let pids = this.trackedPids.get(runId);
    if (!pids) { pids = new Set(); this.trackedPids.set(runId, pids); }
    pids.add(pid);
  }
  async bind(session: BackgroundSession) {
    this.attach(session);
    if (!this.enabled) return;
    this.external = await import('pi-subagents/background-work');
    this.nativeRegistrations();
    // Also ask the native bridge: a missing/malformed bridge must not look like an empty fleet.
    await this.status();
  }
  private nativeRegistrations() {
    const owned = [...registrations].filter(entry => entry.name === 'pi-subagents' &&
      (this.identities.includes(entry.sessionId) || !!entry.sessionFile && this.identities.includes(entry.sessionFile)));
    if (!owned.length) throw managementError('native_liveness_unavailable');
    return owned;
  }
  get needsAttention() { return !this.released && this.attention; }
  get active() { return !this.released && !!this.session && (!this.session.isIdle || this.nativeActive); }
  get nativeActive() {
    if (this.released || !this.session || !this.enabled) return false;
    try {
      const nativeActive = this.nativeRegistrations().some(entry => entry.isActive());
      const owned = this.inspectOwned(this.identities, this.launched);
      for (const id of owned.terminalIds) { this.launched.delete(id); this.trackedPids.delete(id); }
      if (owned.unknown) this.attention = true;
      return nativeActive || owned.unknown || owned.activeIds.length > 0 ||
        !!this.external?.snapshotBackgroundWork(this.identities).items.length;
    } catch { this.attention = true; return true; }
  }
  private request(method: 'status' | 'stop', params?: { id: string }) {
    if (this.released) return Promise.reject(managementError('native_work_released'));
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        unsubscribe();
        this.pendingRequests.delete(abortPending);
      };
      const abortPending = () => {
        cleanup();
        reject(managementError('native_work_released'));
      };
      const timer = setTimeout(() => { cleanup(); reject(managementError('native_work_rpc_timeout')); }, 1000);
      const unsubscribe = this.events.on(`subagents:rpc:v1:reply:${requestId}`, raw => {
        cleanup();
        const reply = replySchema.safeParse(raw);
        if (!reply.success || reply.data.requestId !== requestId || !reply.data.success) reject(managementError('native_work_rpc_failed'));
        else resolve(reply.data.data);
      });
      this.pendingRequests.add(abortPending);
      this.events.emit('subagents:rpc:v1:request', { version: 1, requestId, method, ...(params ? { params } : {}) });
    });
  }
  private async status() { return statusSchema.parse(await this.request('status')); }
  private cancellationDrained(status: z.infer<typeof statusSchema>) {
    if (!this.session?.isIdle || status.fleet.totalActive !== 0 || this.external?.snapshotBackgroundWork(this.identities).items.length) return false;
    // RPC trees are display projections with truncation, not workload limits or terminal proof.
    const owned = this.inspectOwned(this.identities, this.launched);
    for (const id of owned.terminalIds) { this.launched.delete(id); this.trackedPids.delete(id); }
    // A retained foreground nested route can be live while fleet.totalActive is zero.
    // Only a positively proven, non-nested async termination may bypass queued notice liveness.
    return !owned.unknown && !owned.nested && owned.activeIds.length === 0 &&
      (!this.nativeRegistrations().some(entry => entry.isActive()) || owned.terminalIds.length > 0);
  }
  private escalateTrackedPids(remaining: ReadonlySet<string>): number[] {
    const candidates = new Set<number>();
    const includeAll = remaining.size === 0 || remaining.has('unknown');
    for (const [runId, pids] of this.trackedPids) {
      if (includeAll || remaining.has(runId)) for (const pid of pids) candidates.add(pid);
    }
    for (const pid of collectOwnedActivePids(this.identities, remaining)) candidates.add(pid);
    const signaled: number[] = [];
    for (const pid of candidates) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') continue;
      }
      let killed = false;
      try { process.kill(-pid, 'SIGKILL'); killed = true; } catch { /* not a process group leader */ }
      try { process.kill(pid, 'SIGKILL'); killed = true; } catch { /* already exited */ }
      if (killed) signaled.push(pid);
    }
    return signaled;
  }
  /** Wait for healthy background work during an active run without killing healthy subagents; exits promptly on cancel or sustained needsAttention. */
  async waitWhileRunning(isCancelled: () => boolean, attentionTimeoutMs = 5_000): Promise<void> {
    await delay(0);
    let attentionSince: number | undefined;
    while (!isCancelled() && this.active) {
      if (this.needsAttention) {
        attentionSince ??= Date.now();
        if (Date.now() - attentionSince >= attentionTimeoutMs) return;
      } else {
        attentionSince = undefined;
      }
      await delay(50);
    }
  }
  async drain(timeoutMs = 5_000): Promise<{ drained: boolean; remaining: string[] }> {
    const boundedTimeout = Math.max(0, timeoutMs);
    const deadline = Date.now() + boundedTimeout;
    // Yield once for completion callbacks queued by the final foreground event.
    await delay(0);
    while (this.active) {
      if (this.cancelling && this.enabled) {
        try { if (this.cancellationDrained(await this.status())) return { drained: true, remaining: [] }; }
        catch { this.attention = true; }
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        this.attention = true;
        const remainingSet = new Set<string>(this.launched);
        try {
          const owned = this.inspectOwned(this.identities, this.launched);
          for (const id of owned.terminalIds) {
            this.launched.delete(id);
            this.trackedPids.delete(id);
            remainingSet.delete(id);
          }
          for (const id of owned.activeIds) remainingSet.add(id);
          if (owned.unknown && remainingSet.size === 0) remainingSet.add('unknown');
        } catch {
          if (remainingSet.size === 0) remainingSet.add('unknown');
        }
        if (remainingSet.size === 0 && this.session && !this.session.isIdle) {
          remainingSet.add(this.session.sessionId);
        }
        const remaining = [...remainingSet];
        const signaledPids = this.escalateTrackedPids(remainingSet);
        console.warn(JSON.stringify({
          level: 'warn',
          event: 'session_background_drain_timeout',
          sessionId: this.session?.sessionId ?? null,
          timeoutMs: boundedTimeout,
          remaining,
          signaledPids,
        }));
        return { drained: false, remaining };
      }
      await delay(Math.min(50, remainingMs));
    }
    return { drained: true, remaining: [] };
  }
  cancel(timeoutMs = 5000): Promise<boolean> {
    if (this.released || !this.session) return Promise.resolve(true);
    if (this.cancelInFlight) return this.cancelInFlight;
    const work = this.runCancel(timeoutMs).finally(() => {
      if (this.cancelInFlight === work) this.cancelInFlight = undefined;
    });
    this.cancelInFlight = work;
    return work;
  }
  private async runCancel(timeoutMs: number): Promise<boolean> {
    if (this.released || !this.session) return true;
    this.cancelling = true;
    const deadline = Date.now() + timeoutMs;
    try {
      // Pi's abort waits for idle; native before-settle hooks can be waiting on these children.
      // Request their cancellation concurrently, rather than waiting for parent abort first.
      const aborting = this.session.abort();
      void aborting.catch(() => { if (!this.released) this.attention = true; });
      if (!this.enabled) { await within(aborting, deadline - Date.now()); return this.released || !this.active; }
      const requested = new Set<string>();
      do {
        if (this.released) return true;
        const status = await within(this.status(), deadline - Date.now());
        if (this.released) return true;
        const snapshot = status.asyncSnapshot;
        const active = snapshot.runs.filter(run => ['queued', 'running'].includes(run.state));
        for (const run of active) this.launched.add(run.id);
        const owned = this.inspectOwned(this.identities, this.launched);
        for (const id of owned.activeIds) this.launched.add(id);
        for (const id of owned.terminalIds) { this.launched.delete(id); this.trackedPids.delete(id); }
        if (this.cancellationDrained(status)) {
          // Aborted turns cannot start queued completion wakes. Native shutdown persists them for replay.
          await within(aborting, deadline - Date.now());
          return true;
        }
        // The native RPC checks exact session ownership, including restored jobs. Never signal PIDs ourselves.
        await within(Promise.allSettled([...this.launched].filter(id => !requested.has(id)).map(async id => {
          await this.request('stop', { id }); requested.add(id);
        })), deadline - Date.now());
        if (this.released) return true;
        if (!this.active) { await within(aborting, deadline - Date.now()); return true; }
        await within(delay(50), deadline - Date.now());
      } while (Date.now() < deadline);
    } catch { if (this.released) return true; this.attention = true; }
    if (this.released) return true;
    if (this.active) this.attention = true;
    return !this.active;
  }
  release() {
    this.released = true;
    this.trackedPids.clear();
    this.unsubscribe();
    for (const abortPending of [...this.pendingRequests]) abortPending();
    this.pendingRequests.clear();
  }
}

const nativeTempDirectory = () => {
  const root = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim() ||
    (process.getuid ? join(tmpdir(), `pi-subagents-uid-${process.getuid()}`) : undefined);
  return root ? resolve(root) : undefined;
};
const requireNative = createRequire(import.meta.url);
const readers = new Map<string, (...args: unknown[]) => unknown>();
function nativeReader(module: string, name: string) {
  const key = `${module}:${name}`;
  let reader = readers.get(key);
  if (!reader) {
    const root = dirname(dirname(fileURLToPath(import.meta.resolve('pi-subagents'))));
    z.object({ name: z.literal('pi-subagents'), version: z.literal('0.88.1') }).parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    const exports = z.record(z.string(), z.unknown()).parse(requireNative(join(root, 'src', module)));
    reader = z.custom<(...args: unknown[]) => unknown>(value => typeof value === 'function').parse(exports[name]);
    readers.set(key, reader);
  }
  return reader;
}
const object = z.record(z.string(), z.unknown());
const fanoutBudgetSchema = z.object({ version: z.literal(1), rootRunId: z.string(), directory: z.string(), limit: z.number().int().positive() });

/**
 * pi-subagents' executeAsyncSingle writes run-fanout-budget.json (and optional structured-output/)
 * inside async-subagent-runs/<id> before validating model/config, and does not delete the folder on
 * validation errors. spawnRunner always opens runner.stdout.log/stderr.log before spawning a process,
 * so a directory without status.json that contains only pre-launch artifacts never spawned a runner.
 */
function isUnlaunchedAsyncDir(directory: string): boolean {
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'run-fanout-budget.json' && entry.isFile()) {
        fanoutBudgetSchema.parse(JSON.parse(readFileSync(join(directory, entry.name), 'utf8')));
      } else if (entry.name === 'structured-output' && entry.isDirectory()) {
        continue;
      } else {
        return false;
      }
    }
    return true;
  } catch { return false; }
}

function nativeTerminalProven(directory: string, record: Record<string, unknown>) {
  let proof: Record<string, unknown>;
  let notStarted = false;
  if (record.mode === 'workflow') {
    const summary = object.parse(nativeReader('workflows/workflow-child-summary.js', 'parseWorkflowChildSummary')(record.workflowChildren));
    if (summary.workflowRunId !== record.runId) return false;
    const commands = z.array(z.unknown()).parse(nativeReader('runs/shared/host-step-status.js', 'validHostStepNodes')(record.workflowGraph));
    proof = object.parse(nativeReader('runs/background/workflow-terminal-proof.js', 'readWorkflowTerminalProof')(
      directory, record.steps, summary, commands.length, record.endedAt ?? record.lastUpdate ?? record.startedAt));
    if (proof.dispatchClosed !== true) return false;
  } else {
    const recorded = object.safeParse(record.processTerminal);
    const identity = recorded.success ? recorded.data.runnerProcessInstanceId : undefined;
    const rawProof = nativeReader('runs/background/process-terminal.js', 'readProcessTerminal')(directory,
      { runId: record.runId, ...(typeof identity === 'string' ? { runnerProcessInstanceId: identity } : {}) });
    if (rawProof === undefined) {
      // A runner startup failure before any writer started records `not-started` in status
      // without a process-terminal sidecar (matching pi-subagents' workflow-terminal-proof).
      if (record.state === 'failed' && typeof record.error === 'string' && record.error &&
        recorded.success && recorded.data.state === 'not-started' && recorded.data.runId === record.runId) {
        proof = recorded.data;
        notStarted = true;
      } else return false;
    } else {
      proof = object.parse(rawProof);
    }
  }
  if ((!notStarted && proof.state !== 'observed') || proof.runId !== record.runId) return false;
  if (record.mode !== 'workflow' && !notStarted) {
    const instances = z.array(object).parse(proof.instances);
    if (instances.some(instance => instance.kind === 'pi-writer' && object.parse(instance.processTree).state !== 'observed')) return false;
    if (proof.canonicalSession !== undefined && object.parse(proof.canonicalSession).freeAtObservation !== true) return false;
  }
  // The native sidecar certifies writer/tree exit. A later canonical-session lease must also be free.
  const files = [record.sessionFile, ...(Array.isArray(record.steps) ? record.steps.map(step => object.parse(step).sessionFile) : [])];
  for (const file of files) if (typeof file === 'string') {
    const lease = object.parse(nativeReader('runs/shared/session-lease.js', 'inspectSessionLease')(file));
    if (lease.state !== 'free') return false;
  }
  return true;
}

/** Read real native storage; logical terminal states never replace native process/lease proof. */
export function inspectNativeSessionWork(identities: readonly string[], knownIds: ReadonlySet<string>) {
  const result = { activeIds: [] as string[], terminalIds: [] as string[], unknown: false, nested: false };
  const root = nativeTempDirectory();
  if (!root) return { ...result, unknown: true };
  const schema = z.object({ runId: z.string(), sessionId: z.string().optional(), parentWorkflowRunId: z.string().optional(),
    state: nativeStatus.shape.state, steps: z.array(z.unknown()).optional() }).passthrough();
  const records: { data: z.infer<typeof schema>; directory: string; nestedRoot?: string }[] = [];
  const directories = (path: string) => {
    try { return readdirSync(path, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && entry.isDirectory()).map(entry => join(path, entry.name)); }
    catch (error) { if (!missing(error)) result.unknown = true; return []; }
  };
  const read = (directory: string, nestedRoot?: string) => {
    try { records.push({ data: schema.parse(JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8'))), directory, ...(nestedRoot ? { nestedRoot } : {}) }); }
    catch (error) {
      if (missing(error) && !knownIds.has(basename(directory)) && isUnlaunchedAsyncDir(directory)) return;
      result.unknown = true;
    }
  };
  for (const directory of directories(join(root, 'async-subagent-runs'))) read(directory);
  for (const nestedRoot of directories(join(root, 'nested-subagent-runs'))) {
    for (const directory of directories(nestedRoot)) read(directory, basename(nestedRoot));
  }
  const owners = new Set(identities), owned = new Set<string>();
  const childRoots = identities.filter(isAbsolute).map(file => file.replace(/\.jsonl$/, ''));
  const ownsIdentity = (value: unknown) => typeof value === 'string' && (owners.has(value) || childRoots.some(root => inside(root, value)));
  let changed = true;
  while (changed) {
    changed = false;
    for (const { data, nestedRoot } of records) {
      if (owned.has(data.runId)) continue;
      if (knownIds.has(data.runId) || ownsIdentity(data.sessionId) || data.parentWorkflowRunId && owned.has(data.parentWorkflowRunId) || nestedRoot && owned.has(nestedRoot)) {
        owned.add(data.runId); changed = true;
        for (const step of data.steps ?? []) {
          const file = object.parse(step).sessionFile;
          if (typeof file === 'string') owners.add(file);
        }
      }
    }
  }
  for (const { data, directory, nestedRoot } of records.filter(record => owned.has(record.data.runId))) {
    if (nestedRoot) result.nested = true;
    if (['queued', 'running'].includes(data.state)) result.activeIds.push(data.runId);
    else {
      try { if (nativeTerminalProven(directory, data)) result.terminalIds.push(data.runId); else result.unknown = true; }
      catch { result.unknown = true; }
    }
  }
  // Native foreground descendants can exist only in nested event/registry records. Do not
  // turn their truthful host-liveness signal into 'pending notices' based on an empty fleet.
  for (const directory of directories(join(root, 'nested-subagent-events'))) {
    try {
      const metadata = z.object({ rootRunId: z.string(), capabilityToken: z.string() }).parse(JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8')));
      const route = { ...metadata, eventSink: join(directory, 'events'), controlInbox: join(directory, 'controls') };
      nativeReader('runs/shared/nested-events.js', 'resolveNestedRoute')(route);
      const children: unknown[] = [];
      try {
        const registry = z.object({ children: z.array(z.unknown()) }).parse(JSON.parse(readFileSync(join(directory, 'registry.json'), 'utf8')));
        children.push(...registry.children);
      } catch (error) { if (!missing(error)) throw error; }
      for (const name of readdirSync(route.eventSink)) {
        if (!/\.jsonl?$/.test(name)) continue;
        const events = z.array(z.object({ child: z.unknown() })).parse(nativeReader('runs/shared/nested-events.js', 'parseNestedEventRecords')(readFileSync(join(route.eventSink, name), 'utf8'), route));
        if (!events.length) result.nested = true;
        children.push(...events.map(event => event.child));
      }
      let rootOwner = records.find(record => record.data.runId === metadata.rootRunId)?.data.sessionId;
      if (!rootOwner) {
        const name = z.string().parse(nativeReader('runs/background/index-segment.js', 'encodeIndexSegment')(metadata.rootRunId));
        try {
          const history = z.object({ runId: z.literal(metadata.rootRunId), sessionId: z.string() }).parse(JSON.parse(readFileSync(join(root, 'async-subagent-results', 'foreground-history', `${name}.json`), 'utf8')));
          rootOwner = history.sessionId;
        } catch (error) { if (!missing(error)) result.nested = true; }
      }
      if (children.length && (!rootOwner || ownsIdentity(rootOwner) || owned.has(metadata.rootRunId) || knownIds.has(metadata.rootRunId) || children.some(value => {
        const child = object.parse(value);
        return ownsIdentity(child.sessionId) || ownsIdentity(child.sessionFile) || (!child.sessionId && !child.sessionFile);
      }))) result.nested = true;
    } catch { result.nested = true; }
  }
  if ([...knownIds].some(id => !owned.has(id))) result.unknown = true;
  return result;
}

function collectOwnedActivePids(identities: readonly string[], knownIds: ReadonlySet<string>): number[] {
  const pids = new Set<number>();
  const root = nativeTempDirectory();
  if (!root) return [];
  const schema = z.object({
    runId: z.string(),
    sessionId: z.string().optional(),
    parentWorkflowRunId: z.string().optional(),
    state: nativeStatus.shape.state,
    pid: z.number().int().positive().optional(),
    steps: z.array(z.unknown()).optional(),
  }).passthrough();
  const directories = (path: string) => {
    try { return readdirSync(path, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && entry.isDirectory()).map(entry => join(path, entry.name)); }
    catch { return []; }
  };
  const records: { data: z.infer<typeof schema>; nestedRoot?: string }[] = [];
  const read = (directory: string, nestedRoot?: string) => {
    try { records.push({ data: schema.parse(JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8'))), ...(nestedRoot ? { nestedRoot } : {}) }); }
    catch { /* ignore unreadable status during escalation */ }
  };
  for (const directory of directories(join(root, 'async-subagent-runs'))) read(directory);
  for (const nestedRoot of directories(join(root, 'nested-subagent-runs'))) {
    for (const directory of directories(nestedRoot)) read(directory, basename(nestedRoot));
  }
  const owners = new Set(identities), owned = new Set<string>();
  const childRoots = identities.filter(isAbsolute).map(file => file.replace(/\.jsonl$/, ''));
  const ownsIdentity = (value: unknown) => typeof value === 'string' && (owners.has(value) || childRoots.some(r => inside(r, value)));
  let changed = true;
  while (changed) {
    changed = false;
    for (const { data, nestedRoot } of records) {
      if (owned.has(data.runId)) continue;
      if (knownIds.has(data.runId) || ownsIdentity(data.sessionId) || (data.parentWorkflowRunId && owned.has(data.parentWorkflowRunId)) || (nestedRoot && owned.has(nestedRoot))) {
        owned.add(data.runId);
        changed = true;
        for (const step of data.steps ?? []) {
          const parsedStep = object.safeParse(step);
          if (parsedStep.success && typeof parsedStep.data.sessionFile === 'string') owners.add(parsedStep.data.sessionFile);
        }
      }
    }
  }
  for (const { data } of records) {
    if (!owned.has(data.runId) || !['queued', 'running'].includes(data.state)) continue;
    if (typeof data.pid === 'number' && Number.isInteger(data.pid) && data.pid > 1) pids.add(data.pid);
    for (const step of data.steps ?? []) {
      const parsedStep = object.safeParse(step);
      if (!parsedStep.success) continue;
      const ext = object.safeParse(parsedStep.data.externalProcess);
      if (ext.success && typeof ext.data.pid === 'number' && Number.isInteger(ext.data.pid) && ext.data.pid > 1) {
        pids.add(ext.data.pid);
      }
    }
  }
  return [...pids];
}

const leaseSchema = z.object({ version: z.literal(1), sessionFile: z.string(), sessionId: z.string() });
const nativeStatus = z.object({ sessionId: z.string().optional(), state: z.enum(['queued', 'running', 'complete', 'failed', 'partial', 'paused', 'stopped', 'rejected']) });
const uuidSchema = z.uuid();
const STALE_TMP_MS = 60_000;
const inside = (root: string, path: string) => { const suffix = relative(root, path); return !!suffix && !suffix.startsWith('..') && !isAbsolute(suffix); };
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Durable ownership receipts prevent a restarted worker reporting idle before native recovery. */
export class SessionWorkJournal {
  private directory: string;
  private unresolved = new Set<string>();
  private owned = new Set<string>();
  private unknown = false;
  constructor(private root: string, options: { staleTmpMs?: number } = {}) {
    this.staleTmpMs = options.staleTmpMs ?? STALE_TMP_MS;
    this.directory = join(root, '.outpost-native-work');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.scan();
  }
  private staleTmpMs: number;
  private scan() {
    this.unknown = false;
    const nextUnresolved = new Set<string>();
    const receiptSessionIds = new Map<string, string>();
    try {
      for (const name of readdirSync(this.directory)) {
        const entryPath = join(this.directory, name);
        if (name.endsWith('.tmp')) {
          try {
            const stat = statSync(entryPath);
            if (stat.isFile() && Date.now() - stat.mtimeMs >= this.staleTmpMs) {
              rmSync(entryPath, { force: true });
            }
          } catch { /* Concurrent rename/removal of staging file is benign. */ }
          continue;
        }
        try {
          const lease = leaseSchema.parse(JSON.parse(readFileSync(entryPath, 'utf8')));
          if (!inside(this.root, lease.sessionFile)) throw managementError('native_work_receipt_invalid');
          nextUnresolved.add(lease.sessionFile);
          receiptSessionIds.set(lease.sessionId, lease.sessionFile);
        } catch { this.unknown = true; }
      }
    } catch { this.unknown = true; }
    for (const file of this.owned) nextUnresolved.add(file);
    this.unresolved = nextUnresolved;
    this.discoverNativeWork(receiptSessionIds);
  }
  /** Re-verify disk receipts and native run status so completed background work clears needsAttention without restarting the worker. */
  reconcile() {
    if (!this.needsAttention) return;
    this.scan();
  }
  private indexSessionFiles(rootDir = this.root): Map<string, string> {
    const byId = new Map<string, string>();
    const scan = (dir: string, depth: number) => {
      if (depth > 3) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) { scan(full, depth + 1); continue; }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const stem = entry.name.slice(0, -'.jsonl'.length);
        const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
        if (match) byId.set(match[1]!.toLowerCase(), full);
      }
    };
    scan(rootDir, 0);
    return byId;
  }
  private discoverNativeWork(receiptSessionIds: Map<string, string>) {
    const tempRoot = nativeTempDirectory();
    if (!tempRoot) { this.unknown = true; return; }
    const directories = (path: string) => {
      try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => join(path, entry.name)); }
      catch (error) { if (!missing(error)) this.unknown = true; return []; }
    };
    const runs = [...directories(join(tempRoot, 'async-subagent-runs')),
      ...directories(join(tempRoot, 'nested-subagent-runs')).flatMap(directories)];
    let sessionFilesByUuid: Map<string, string> | undefined;
    const resolveUuidSession = (sessionId: string, status: Record<string, unknown>): string | null => {
      const fromReceipt = receiptSessionIds.get(sessionId);
      if (fromReceipt) return fromReceipt;
      sessionFilesByUuid ??= this.indexSessionFiles();
      const fromFile = sessionFilesByUuid.get(sessionId.toLowerCase());
      if (fromFile) return fromFile;
      if (typeof status.sessionFile === 'string' && isAbsolute(status.sessionFile) && inside(this.root, status.sessionFile)) {
        return status.sessionFile;
      }
      if (typeof status.sessionRoot === 'string' && isAbsolute(status.sessionRoot) &&
          (status.sessionRoot === this.root || inside(this.root, status.sessionRoot))) {
        return sessionId;
      }
      return null;
    };
    for (const directory of runs) {
      let status;
      try { status = nativeStatus.passthrough().parse(JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8'))); }
      catch (error) {
        if (missing(error) && isUnlaunchedAsyncDir(directory)) continue;
        this.unknown = true; continue;
      }
      if (!status.sessionId) { this.unknown = true; continue; }
      let trackedKey: string;
      if (isAbsolute(status.sessionId)) {
        if (!inside(this.root, status.sessionId)) continue;
        trackedKey = status.sessionId;
      } else if (uuidSchema.safeParse(status.sessionId).success) {
        const matched = resolveUuidSession(status.sessionId, status);
        if (!matched) continue;
        trackedKey = matched;
      } else {
        this.unknown = true; continue;
      }
      try {
        if (['queued', 'running'].includes(status.state) || !nativeTerminalProven(directory, status)) this.unresolved.add(trackedKey);
      } catch { this.unresolved.add(trackedKey); }
    }
  }
  get needsAttention() { return this.unknown || [...this.unresolved].some(file => !this.owned.has(file)); }
  needsAttentionForTask(taskSessionRoot: string): boolean {
    const normalized = resolve(taskSessionRoot);
    let taskUuids: Map<string, string> | undefined;
    for (const entry of this.unresolved) {
      if (this.owned.has(entry)) continue;
      if (isAbsolute(entry)) {
        if (entry === normalized || inside(normalized, entry)) return true;
      } else {
        taskUuids ??= this.indexSessionFiles(normalized);
        if (taskUuids.has(entry.toLowerCase())) return true;
      }
    }
    return false;
  }
  get unresolvedSessions() { return [...this.unresolved]; }
  private path(sessionFile: string) { return join(this.directory, `${createHash('sha256').update(sessionFile).digest('hex')}.json`); }
  own(session: SessionIdentity) {
    if (!session.sessionFile || !inside(this.root, session.sessionFile)) throw managementError('native_work_session_path_invalid');
    const path = this.path(session.sessionFile), staging = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(staging, JSON.stringify({ version: 1, sessionFile: session.sessionFile, sessionId: session.sessionId }), { mode: 0o600, flag: 'wx' });
      renameSync(staging, path);
    } finally { rmSync(staging, { force: true }); }
    this.unresolved.add(session.sessionFile);
    this.owned.add(session.sessionFile);
    if (this.unresolved.has(session.sessionId)) this.owned.add(session.sessionId);
  }
  releaseOwnership(session: SessionIdentity) {
    if (session.sessionFile) this.owned.delete(session.sessionFile);
    this.owned.delete(session.sessionId);
  }
  settled(session: SessionIdentity) {
    if (!session.sessionFile) return;
    rmSync(this.path(session.sessionFile), { force: true });
    this.unresolved.delete(session.sessionFile);
    this.owned.delete(session.sessionFile);
    this.unresolved.delete(session.sessionId);
    this.owned.delete(session.sessionId);
  }
}
