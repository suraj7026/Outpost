import { join } from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { Ledger } from '../core/ledger.js';
import { ClientCommand, Fault, formatErrorForLog, id, now, requireThat, controlModes, autoPolicyVersion } from '../core/contracts.js';
import { registerBuiltin, securityPath } from '../policy/auto-policy.js';
import type { Json } from '../core/contracts.js';
import { Devices, Gate } from '../policy/trust.js';
import type { Action } from '../policy/trust.js';
import { expireDueApprovals } from '../policy/migration.js';
import { TaskInstruction, Tasks } from '../tasks/tasks.js';
import type { Task } from '../tasks/tasks.js';
import { TaskQueue, QueueEnqueueInput, QueueMoveInput, QueueUpdateInput } from '../tasks/queue.js';
import type { QueueItem } from '../tasks/queue.js';
import { Workspace, Artifacts } from '../artifacts/files.js';
import { WorkspaceReview, WorkspaceFilesInput, WorkspaceReadInput } from '../artifacts/workspace-review.js';
import { registerCommands } from '../processes/runner.js';
import { registerInventory } from '../operations/machine.js';
import { runtimeConfig, RuntimeConfigRequest, updateRuntimeConfig } from '../pi-management/runtime-config.js';
import { RemotePiRuntime } from '../pi-adapter/remote-runtime.js';
import { WorkerClient } from '../pi-worker/client.js';
import { ManagementError, ManagementRequest, ModelRef } from '../pi-management/contracts.js';
import { profileCSV } from '../data/analysis.js';
import { renderHTML } from '../documents/documents.js';
import { MemoryStore } from '../memory/memory.js';
import { CalendarScheduleDefinition, Scheduler } from '../scheduler/scheduler.js';
import { CALENDAR_LIMITS, CalendarTimestamp, MAX_CALENDAR_TIMESTAMP, previewCalendar, validateCalendarDefinition } from '../scheduler/calendar.js';
import { registerAutomationTools } from '../scheduler/tools.js';
import { Notifications } from '../notifier/apns.js';
import type { InferenceConfiguration } from '../models/inference.js';
import { registerHosts } from '../operations/hosts.js';
import type { HostAdministration } from '../operations/hosts.js';
import { LiveFeed } from './live.js';
import { interruptedSubagent } from '../pi-adapter/subagent-contract.js';
import { BrowserSessions } from '../browser/sessions.js';
import { BrowserControl } from '../browser/control.js';
import { googleSearchChallengeMessage } from '../browser/challenge.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserSessionOptions } from '../browser/sessions.js';
import { registerDirectBrowser } from '../browser/direct.js';
import { registerBuiltinSkills } from '../capabilities/builtin-skills.js';
import { registerPublicWeb } from '../research/public-web.js';
import { Maintenance } from '../environment/maintenance.js';
import { Installation } from '../environment/installation.js';
import { ServerUpdater, type ServerUpdaterOptions } from '../environment/updater.js';
import type { EnvironmentOptions } from '../environment/contracts.js';
import { collectRecoveryDiagnostics, RecoveryInput, RecoveryInvestigationInput, recoveryAllowsDispatch, recoveryInvestigationGoal, recoveryStatus } from '../diagnostics/recovery.js';

export const publicKinds = ['task','policy','message','queue_item','action','artifact','inbox','automation','memory','identity','capability','browser','browser_control','workflow','source','citation','deployment_evidence','operation','device','recovery','tool_stream','subagent_run'];
const wire = (value: unknown): Json => z.json().parse(value);
export class Coordinator {
  readonly browsers: BrowserSessions | undefined;
  readonly browserControl: BrowserControl | undefined;
  readonly environment: Installation;
  readonly maintenance: Maintenance;
  readonly updater: ServerUpdater;
  readonly live: LiveFeed;
  readonly devices: Devices; readonly tasks: Tasks; readonly queue: TaskQueue; readonly artifacts: Artifacts; readonly memory: MemoryStore; readonly scheduler: Scheduler;
  private managementWrites = new Map<string, number>();
  private gates = new Map<string,Gate>(); private runtimes = new Map<string,RemotePiRuntime>(); private jobs = new Set<string>();
  private baseCatalogue: ReturnType<Gate['catalogue']> | undefined;
  private runtimeJobs = new Set<Promise<void>>();
  private activeRuns = new Map<string, Promise<void>>();
  private restartingTasks = new Set<string>();
  private inFlightDispatches = new Set<Promise<void>>();
  private unsettledRetries = new Map<string, { attempts: number; nextAttemptAt: number; alerted: boolean }>();
  private static readonly MAX_CONCURRENT_DISPATCHES = 8;
  private static readonly MAX_STEER_SETTLE_RETRIES = 4;
  private supersededRuns = new Set<Promise<void>>();
  private drains = new Set<Promise<void>>();
  private closing = false;
  constructor(readonly db: Ledger, readonly root: string, private options: { workspaceRoot?: string; sharedWorkspaces?: boolean; apiKey?: string; roles?: unknown; executables?: string[]; inference?: InferenceConfiguration; unrestrictedCommands?: boolean; hosts?: HostAdministration; browser?: BrowserSessionOptions; searchEndpoint?: string; worker?: WorkerClient; environment?: EnvironmentOptions; updater?: ServerUpdaterOptions } = {}) {
    this.environment = new Installation(db, options.environment);
    this.updater = new ServerUpdater({ ...options.updater, currentRelease: () => this.environmentDescriptor().runtime.release });
    db.db.exec('CREATE TABLE IF NOT EXISTS credential_leases(id TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL)');
    this.live = new LiveFeed(db);
    this.browsers = options.browser ? new BrowserSessions(db, root, options.browser) : undefined;
    for (const kind of ['message','tool_stream']) for (const record of db.list(kind)) if (record.data.streaming) db.put(kind,record.id,record.revision,{ ...record.data,streaming: false,interrupted: true });
    for (const record of db.list('subagent_run')) if (record.data.streaming) db.put('subagent_run', record.id, record.revision,
      { ...record.data, ...interruptedSubagent(record.data), streaming: false, interrupted: true });
    this.devices = new Devices(db); this.tasks = new Tasks(db); this.queue = new TaskQueue(db); this.artifacts = new Artifacts(db,join(root,'artifacts')); this.memory = new MemoryStore(db); this.scheduler = new Scheduler(db,this.tasks);
    this.tasks.recover();
    this.queue.resetSteering();
    this.maintenance = new Maintenance(
      db,
      this.tasks,
      options.worker,
      () => this.jobs.size > 0
        || this.managementWrites.size > 0
        || this.activeRuns.size > 0
        || this.runtimeJobs.size > 0
        || this.inFlightDispatches.size > 0
        || Array.from(this.gates.values()).some(g => g.hasInFlight())
        || Array.from(this.runtimes.entries()).some(([taskId, r]) => r.isActive(taskId))
        || (this.browserControl !== undefined && this.db.db.isOpen && this.db.list('browser_control').some(row => ['pending', 'human', 'releasing'].includes(String(row.data.state)))),
    );
    if (this.browsers) this.browserControl = new BrowserControl(
      db,
      this.browsers,
      taskId => {
        const task = db.need<Task>('task', taskId);
        requireThat(!['cancelled', 'completed'].includes(task.data.state), 'terminal_task');
        db.put('task', taskId, task.revision, { ...task.data, state: 'paused', blocker: 'You have control of the browser. Hand back when ready to continue.' }, 'task.browser_takeover');
      },
      async taskId => {
        await this.runtimes.get(taskId)?.abort(taskId);
        for (let attempt = 0; attempt < 1000 && this.runtimes.get(taskId)?.isActive(taskId); attempt++) await delay(10);
        requireThat(!this.runtimes.get(taskId)?.isActive(taskId), 'browser_runtime_not_settled');
      },
      undefined,
      (taskId, prompt, instruction) => {
        const task = db.get<Task>('task', taskId);
        if (!task || task.data.state !== 'paused') return false;
        db.transaction(() => {
          this.tasks.control(taskId, task.revision, 'resume', instruction?.modelRef,
            instruction ? { instruction: instruction.text } : { resumePrompt: prompt });
          this.resolveBrowserNotices(taskId, 'owner_returned_control');
        });
        void this.drain();
        return true;
      },
      taskId => {
        const task = db.get<Task>('task', taskId);
        if (task && task.data.state === 'paused') {
          db.put('task', taskId, task.revision, { ...task.data, blocker: 'Browser control returned. Resume Outpost or send a follow-up message to continue.' }, 'task.browser_released');
        }
        void this.drain();
      },
    );
    db.db.prepare("UPDATE outbox SET state='unknown' WHERE state='claimed'").run();
    for (const operation of db.list('operation')) if (operation.data.state === 'running') db.put('operation',operation.id,operation.revision,{ ...operation.data,state: 'unknown',error: 'Coordinator restarted; reconcile before retry' });
    for (const action of db.list<Action>('action')) if (action.data.state === 'dispatching') db.put('action',action.id,action.revision,{ ...action.data,state: 'unknown',result: { error: 'Coordinator restarted; reconcile before retry' } });
  }
  private resolveBrowserNotices(taskId: string, resolution: string) {
    this.browsers?.clearHumanWait(taskId);
    for (const notice of this.db.list('inbox')) {
      if (notice.data.taskId === taskId && notice.data.category === 'browser_human_needed' && notice.data.state === 'pending') {
        this.db.put('inbox', notice.id, notice.revision, { ...notice.data, state: 'resolved', resolution });
      }
    }
  }
  get dispatchEnabled() { return recoveryAllowsDispatch(recoveryStatus(this.db)); }
  private hasPendingOrDispatchingAction(taskId: string): boolean {
    return !!this.db.db.prepare(
      "SELECT 1 FROM records WHERE kind='action' AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.state') IN ('pending','dispatching') LIMIT 1",
    ).get(taskId);
  }
  private isBrowserHeld(taskId: string): boolean {
    return Boolean(
      this.browsers?.isHeld(taskId) ||
      ['pending', 'human', 'releasing'].includes(String(this.browserControl?.status(taskId)?.state)),
    );
  }
  private requireSteerAvailable(taskId: string, task: Task) {
    requireThat(!this.isBrowserHeld(taskId), 'browser_control_held', 'Hand back browser control before steering.');
    requireThat(task.state !== 'waiting_for_approval', 'approval_pending', 'Review the pending approval before steering.');
  }
  private hasPendingTaskOutbox(taskId: string): boolean {
    return !!this.db.db.prepare(
      "SELECT 1 FROM outbox WHERE state IN ('pending','claimed') AND topic IN ('task.run','task.resume','task.steer','task.pause','task.cancel','queue.steer') AND json_extract(payload,'$.taskId')=? LIMIT 1",
    ).get(taskId);
  }
  private canFastPathEnqueue(taskId: string, task: Task): boolean {
    return !this.runtimes.get(taskId)?.isActive(taskId)
      && ['verifying', 'paused', 'interrupted', 'failed', 'waiting_for_capacity'].includes(task.state)
      && !this.hasPendingOrDispatchingAction(taskId)
      && !this.isBrowserHeld(taskId)
      && this.queue.list(taskId).length === 0
      && !this.hasPendingTaskOutbox(taskId);
  }
  private evictIfTerminal(taskId: string): boolean {
    if (!this.db.db.isOpen) return false;
    const task = this.db.get<Task>('task', taskId);
    if (task && !['completed', 'cancelled'].includes(task.data.state)) return false;
    if (this.runtimes.get(taskId)?.isActive(taskId)) return false;
    if (this.gates.get(taskId)?.isActive(taskId)) return false;
    if (this.hasPendingOrDispatchingAction(taskId)) return false;
    if (!this.isBrowserHeld(taskId) && this.browsers?.isOpen(taskId) &&
        (task?.data.state !== 'completed' || !this.browsers.isVisible(taskId))) {
      void this.browsers.stop(taskId, task?.data.state === 'cancelled' ? 'Task cancelled' : 'Task completed');
    }
    this.gates.delete(taskId);
    this.runtimes.delete(taskId);
    return true;
  }
  private evictTerminalTasks(): void {
    if (!this.db.db.isOpen) return;
    for (const taskId of new Set([...this.gates.keys(), ...this.runtimes.keys()])) this.evictIfTerminal(taskId);
  }
  private registerTools(gate: Gate, taskId: string, workspace: Workspace) {
    workspace.register(gate); registerInventory(gate); registerCommands(gate,workspace,new Set(this.options.executables ?? []),this.options.unrestrictedCommands);
    registerBuiltinSkills(gate);
    registerPublicWeb(gate, this.options.searchEndpoint);
    registerAutomationTools(gate,this.scheduler,{ workerAvailable: !!this.options.worker, callerMode: () => gate.policy(taskId).data.mode, assertWritable: () => {
      requireThat(!this.maintenance.holding,'maintenance_in_progress');
      requireThat(this.dispatchEnabled,'recovery_dispatch_disabled');
    } });
    if (this.options.hosts) registerHosts(gate,this.options.hosts,taskId);
    if (this.browsers) registerDirectBrowser(gate,this.browsers,this.artifacts,taskId,(humanTaskId, reason) => {
      const task = this.db.need<Task>('task', humanTaskId);
      if (!['cancelled', 'completed'].includes(task.data.state)) {
        this.db.put('task', humanTaskId, task.revision, { ...task.data, state: 'paused', blocker: `Owner browser takeover requested: ${reason}` }, 'task.browser_human_requested');
        this.db.put('inbox', id(), 0, { taskId: humanTaskId, category: 'browser_human_needed', state: 'pending', title: 'Browser sign-in or input needed', body: reason });
      }
    });
    registerBuiltin(gate, 'recovery.inspect',{ version: 1,effects: ['machine.read'],inputSchema: z.toJSONSchema(RecoveryInput),description: 'Reads bounded authoritative recovery diagnostics for this environment. Configuration is not proof of runtime health. Does not repair, create records or release holds.',parse: input => RecoveryInput.parse(input),target: () => 'environment recovery',execute: async () => wire(this.recoveryDiagnostics()) });
    const ArtifactRead = z.strictObject({ artifactId: z.uuid() });
    registerBuiltin(gate, 'artifact.read_text',{ version: 1,effects: ['workspace.read'],inputSchema: z.toJSONSchema(ArtifactRead),description: 'Reads a published text artifact by its UUID artifactId. For workspace paths such as STATUS.md use file.read instead.',parse: input => ArtifactRead.parse(input),target: args => String(args.artifactId),execute: async args => {
      const artifact = this.db.need('artifact',String(args.artifactId)); requireThat(artifact.data.taskId === taskId,'artifact_scope_denied');
      const bytes = this.artifacts.read(artifact.id); requireThat(bytes.length <= 1024*1024 && !bytes.includes(0),'text_artifact_required');
      return { name: artifact.data.name ?? '',text: bytes.toString('utf8'),hash: artifact.data.hash ?? '' };
    } });
    const ProfileInput = z.strictObject({ path: z.string() }), ReportInput = z.record(z.string(), z.json());
    registerBuiltin(gate, 'data.profile',{ version: 1,effects: ['workspace.read'],inputSchema: z.toJSONSchema(ProfileInput),description: 'Profiles a CSV file at a relative workspace path.',parse: input => ProfileInput.parse(input),target: args => String(args.path),execute: async args => profileCSV(workspace.read(String(args.path))) }, args => securityPath(String(args.path)) ? 'security' : 'routine');
    gate.register('document.report',{ version: 1,effects: ['workspace.write'],inputSchema: z.toJSONSchema(ReportInput),description: 'Publishes an HTML report from a JSON object.',parse: input => ReportInput.parse(input),target: () => 'task artifacts',execute: async args => wire(this.artifacts.publish(taskId,'report.html','text/html',Buffer.from(renderHTML(args)))) });
  }
  private toolCatalogue() {
    if (this.baseCatalogue) return this.baseCatalogue;
    // Build metadata on a discarded, non-executable gate without creating a task or workspace directory.
    const gate = new Gate(this.db,!!this.options.hosts, () => {
      throw new Fault('catalogue_only', 'Catalogue gate cannot execute actions', 500);
    });
    const workspace = Object.create(Workspace.prototype) as Workspace;
    this.registerTools(gate, '', workspace);
    this.baseCatalogue = gate.catalogue();
    return this.baseCatalogue;
  }
  gate(taskId: string) {
    const task = this.db.need<Task>('task',taskId); z.uuid().parse(taskId);
    let gate = this.gates.get(taskId); if (gate) return gate;
    gate = new Gate(this.db,!!this.options.hosts, () => {
      requireThat(!this.closing, 'coordinator_stopping');
      requireThat(!this.maintenance.holding, 'maintenance_in_progress');
      requireThat(this.dispatchEnabled, 'recovery_dispatch_disabled');
    }, key => !!this.runtimes.get(key)?.isActive(key));
    const workspace = new Workspace(join(this.options.workspaceRoot ?? join(this.root,'workspaces'),taskId),this.options.sharedWorkspaces);
    this.registerTools(gate, taskId, workspace);
    this.gates.set(taskId,gate); return gate;
  }
  private queueOperation(taskId: string, topic: string, payload: Record<string,Json>) {
    const operationId = id();
    this.db.put('operation',operationId,0,{ taskId,topic,state: 'accepted',error: null });
    this.db.enqueue(topic,{ ...payload,taskId,operationId },operationId);
    return { operationId,status: 'accepted' };
  }
  command(input: unknown) {
    requireThat(!this.closing, 'coordinator_stopping');
    const command = ClientCommand.parse(input);
    // Investigation retries return their accepted task; new admission is checked inside db.accept.
    if (this.maintenance.holding && command.type !== 'recovery.investigate') requireThat(this.maintenance.status().state === 'draining' && ['task.pause', 'task.cancel'].includes(command.type), 'maintenance_in_progress');
    this.environment.requireProtocol(command.protocolVersion);
    if (command.protocolVersion === 2) this.environment.requireTarget(command.environmentId);
    requireThat(Math.abs(Date.now()-command.issuedAt) < 300000,'expired_command');
    const accepted = this.db.accept(command,() => {
      const { type,aggregateId: key,expectedRevision: expected,payload } = command;
      switch (type) {
        case 'recovery.investigate': {
          z.uuid().parse(key); requireThat(expected === 0,'stale_revision');
          const selection = RecoveryInvestigationInput.parse(payload);
          requireThat(!this.maintenance.holding,'maintenance_in_progress');
          requireThat(this.dispatchEnabled,'recovery_dispatch_disabled');
          requireThat(this.runtimeStatus().configured,'runtime_not_configured');
          requireThat(!selection.modelRef || !!this.options.worker,'pi_worker_required');
          return wire(this.tasks.create(key,{ ...selection,profile: 'operations',mode: selection.mode,goal: recoveryInvestigationGoal(this.recoveryDiagnostics(), selection.mode) }));
        }
        case 'task.create': z.uuid().parse(key); requireThat(expected === 0,'stale_revision'); requireThat(!payload.modelRef || !!this.options.worker,'pi_worker_required'); return wire(this.tasks.create(key,payload));
        case 'task.steer': {
          requireThat(!payload.modelRef || !!this.options.worker,'pi_worker_required');
          return wire(this.tasks.steer(key,expected,z.string().parse(payload.text),payload.modelRef ? ModelRef.parse(payload.modelRef) : undefined));
        }
        case 'task.queue.enqueue': {
          const parsed = QueueEnqueueInput.parse(payload);
          requireThat(!parsed.modelRef || !!this.options.worker,'pi_worker_required');
          const task = this.db.need<Task>('task', key);
          if (parsed.delivery === 'steer') {
            requireThat(this.options.worker, 'pi_worker_required');
            this.requireSteerAvailable(key, task.data);
            const item = this.queue.enqueue(key, parsed.text, parsed.modelRef);
            return wire(this.queue.markSteering(item.id, item.revision));
          }
          if (this.canFastPathEnqueue(key, task.data)) {
            return wire(this.tasks.steer(key, task.revision, parsed.text, parsed.modelRef));
          }
          return wire(this.queue.enqueue(key, parsed.text, parsed.modelRef));
        }
        case 'task.queue.update': {
          const parsed = QueueUpdateInput.parse(payload);
          requireThat(!parsed.modelRef || !!this.options.worker,'pi_worker_required');
          return wire(this.queue.update(key, expected, parsed));
        }
        case 'task.queue.move': {
          return wire(this.queue.move(key, expected, QueueMoveInput.parse(payload)));
        }
        case 'task.queue.cancel': {
          z.strictObject({}).parse(payload);
          return wire(this.queue.cancel(key, expected));
        }
        case 'task.queue.clear': {
          z.strictObject({}).parse(payload);
          return wire(this.queue.clear(key));
        }
        case 'task.queue.steer': {
          z.strictObject({}).parse(payload);
          const item = this.db.need<QueueItem>('queue_item', key);
          const task = this.db.need<Task>('task', item.data.taskId);
          this.requireSteerAvailable(item.data.taskId, task.data);
          return wire(this.queue.markSteering(key, expected));
        }
        case 'task.resume': {
          const resumeInput = TaskInstruction.partial().extend({ force: z.boolean().optional() }).parse(payload);
          requireThat(!resumeInput.modelRef || !!this.options.worker, 'pi_worker_required');
          requireThat(!this.isBrowserHeld(key), 'browser_control_held');
          requireThat(!this.browsers?.isAwaitingSearchVerification(key), 'browser_captcha_required', googleSearchChallengeMessage);
          this.resolveBrowserNotices(key, 'resumed');
          return wire(this.tasks.control(key, expected, 'resume', resumeInput.modelRef, {
            ...(resumeInput.force ? { force: true } : {}),
            ...(resumeInput.text !== undefined ? { instruction: resumeInput.text } : {}),
          }));
        }
        case 'task.pause': {
          const task = this.tasks.control(key, expected, 'pause');
          this.queue.resetSteering(key);
          return wire(task);
        }
        case 'task.cancel': return wire(this.tasks.control(key, expected, 'cancel'));
        case 'policy.change': return wire(this.gate(key).changePolicy(key,expected,payload.mode));
        case 'action.propose': {
          this.db.need('task',key); const tool = z.string().parse(payload.tool), args = z.record(z.string(),z.json()).parse(payload.arguments);
          return this.queueOperation(key,'action.propose',{ tool,arguments: args });
        }
        case 'approval.decide': {
                  const action = this.db.need<Action>('action', key);
                  return wire(this.gate(action.data.taskId).decide(key, expected, command.deviceId, payload));
                }
                case 'action.dispatch': { const action = this.db.need<Action>('action',key); requireThat(action.revision === expected,'stale_revision'); requireThat(action.data.state === 'authorized','not_authorized'); return this.queueOperation(action.data.taskId,'action.dispatch',{ actionId: key }); }
        case 'artifact.begin': {
          const value = z.strictObject({ name: z.string(),mime: z.string(),size: z.number().int(),hash: z.string() }).parse(payload);
          return wire(this.artifacts.begin(key,value.name,value.mime,value.size,value.hash));
        }
        case 'artifact.chunk': {
          const value = z.strictObject({ offset: z.number().int().nonnegative(),base64: z.string().max(700000) }).parse(payload);
          return wire(this.artifacts.chunk(key,value.offset,Buffer.from(value.base64,'base64')));
        }
        case 'artifact.complete': return wire(this.artifacts.complete(key));
        case 'automation.save': return wire(this.scheduler.save(key,expected,payload));
        case 'automation.delete': {
          z.strictObject({}).parse(payload);
          return wire(this.scheduler.delete(key,expected));
        }
        case 'memory.save': return wire(this.memory.save(z.strictObject({ text: z.string(),project: z.string(),identityId: z.string(),source: z.string(),provenance: z.literal('owner') }).parse(payload)));
        case 'memory.forget': return wire(this.memory.forget(key,expected));
        case 'memory.shared': {
          requireThat(command.protocolVersion === 2, 'shared_memory_requires_verified_server');
          requireThat(expected === 0, 'invalid_shared_memory_revision');
          const value = z.strictObject({ text: z.string().trim().min(1).max(20000).nullable() }).parse(payload);
          return wire(this.memory.applyShared(z.uuid().parse(key),value.text));
        }
        case 'device.register_push': {
          const value = z.strictObject({ token: z.string(),topic: z.string().min(1),environment: z.enum(['sandbox','production']) }).parse(payload);
          return wire(new Notifications(this.db).register(command.deviceId,value.token,value.topic,value.environment));
        }
        case 'device.revoke':
          requireThat(!this.managementWrites.get(key) && !this.db.db.prepare('SELECT 1 FROM credential_leases WHERE device_id=? AND expires_at>? LIMIT 1').get(key,Date.now()), 'credential_commit_in_progress', 'A credential operation is settling. Retry revocation after it completes.');
          return wire(this.devices.revoke(key,expected));
        case 'recovery.resume': {
          requireThat(key === 'server' && payload.acknowledged === true,'recovery_acknowledgment_required');
          const hold = this.db.need('recovery',key);
          const expiredNotice = this.db.get('inbox', 'maintenance_checkpoint_expired');
          if (expiredNotice?.data.state === 'pending') {
            this.db.put('inbox', 'maintenance_checkpoint_expired', expiredNotice.revision, { ...expiredNotice.data, state: 'resolved', resolution: 'recovery_resumed' });
          }
          return wire(this.db.put('recovery',key,expected,{ ...hold.data,dispatchEnabled: true,resumedBy: command.deviceId }));
        }
        default: throw new Fault('unknown_command','Unsupported command',400);
      }
    });
    if (command.type === 'device.revoke') this.browserControl?.revoke(command.aggregateId);
    if (['task.pause','task.cancel'].includes(command.type) || (command.type === 'task.resume' && command.payload.force === true)) {
      if (command.type === 'task.pause' || command.type === 'task.resume') this.queue.resetSteering(command.aggregateId);
      const prevRun = this.activeRuns.get(command.aggregateId);
      if (prevRun) this.supersededRuns.add(prevRun);
      this.gates.get(command.aggregateId)?.stop(command.aggregateId);
      if (command.type === 'task.cancel') void this.browsers?.stop(command.aggregateId,'Task cancelled');
      const abort = this.runtimes.get(command.aggregateId)?.abort(command.aggregateId);
      if (command.type === 'task.cancel') {
        this.evictIfTerminal(command.aggregateId);
        if (abort) void abort.then(() => this.evictIfTerminal(command.aggregateId), () => this.evictIfTerminal(command.aggregateId));
      }
    }
    return accepted;
  }
  async agentRequest(deviceId: string, input: unknown) {
    requireThat(this.options.worker, 'pi_worker_unavailable', 'Server Pi management is not enabled.');
    requireThat(!this.db.need('device', deviceId).data.revoked, 'revoked_device');
    if (input && typeof input === 'object' && 'type' in input &&
      (input.type === 'runtime.set_extension_enabled' || input.type === 'runtime.set_default_task_mode')) {
      requireThat(!this.closing, 'coordinator_stopping');
      requireThat(!this.maintenance.holding, 'maintenance_in_progress');
      return updateRuntimeConfig(this.db, RuntimeConfigRequest.parse(input));
    }
    const request = ManagementRequest.parse(input);
    if (['maintenance.stage', 'maintenance.prepare', 'maintenance.status', 'maintenance.cancel'].includes(request.type)) return this.maintenance.request(deviceId, request);
    requireThat(!['maintenance.hold', 'maintenance.release'].includes(request.type), 'maintenance_internal_operation');
    if (this.maintenance.holding) requireThat(['catalogue', 'runtime.inventory', 'transfer.inventory', 'transfer.history', 'transfer.status', 'transfer.cancel', 'login.status', 'login.answer', 'login.cancel'].includes(request.type), 'maintenance_in_progress');
    const writes = !['catalogue', 'refresh', 'login.status', 'login.start', 'login.cancel'].includes(request.type);
    const leaseId = id();
    if (writes) {
      this.managementWrites.set(deviceId, (this.managementWrites.get(deviceId) ?? 0) + 1);
      this.db.db.prepare('DELETE FROM credential_leases WHERE expires_at<=?').run(Date.now());
      this.db.db.prepare('INSERT INTO credential_leases VALUES(?,?,?)').run(leaseId, deviceId, Date.now() + 30000);
    }
    let settled = false;
    try {
      const result = await this.options.worker.request({ type: 'management', owner: deviceId, request });
      settled = true;
      if (request.type === 'runtime.inventory') {
        const inventory = z.object({ extensionStates: z.record(z.string(), z.string()).optional() }).passthrough().parse(result);
        const config = runtimeConfig(this.db);
        const extensionStates = { ...inventory.extensionStates };
        for (const [name, enabled] of Object.entries(config.extensions.enabled)) {
          if (!enabled && extensionStates[name] === 'enabled') extensionStates[name] = 'disabled';
        }
        return { ...inventory, extensionStates, config };
      }
      return result;
    }
    finally {
      if (writes) {
        if (settled) this.db.db.prepare('DELETE FROM credential_leases WHERE id=?').run(leaseId);
        const remaining = (this.managementWrites.get(deviceId) ?? 1) - 1;
        if (remaining) this.managementWrites.set(deviceId, remaining); else this.managementWrites.delete(deviceId);
      }
    }
  }
  runtimeStatus() {
    return { controlModes: [...controlModes], autoPolicyVersion, piManagement: !!this.options.worker, configured: !!this.options.worker, messageQueue: true, steerAndRestart: !!this.options.worker, defaultTaskMode: runtimeConfig(this.db).defaultTaskMode,model: this.options.inference?.model ?? null,hostAdministration: !!this.options.hosts,browserEngine: this.browsers?.engine ?? null,browserDirect: !!this.browsers,browserTakeover: !!this.browserControl,browserPageStream: !!this.browsers, browserProtocol: this.browsers ? 2 : null,openBrowsers: this.browsers?.listOpen().length ?? 0,browserControlEpoch: this.browserControl?.epoch ?? null,unrestrictedCommands: !!this.options.unrestrictedCommands };
  }
  environmentDescriptor() {
    return this.environment.descriptor({ worker: !!this.options.worker, hostAdministration: !!this.options.hosts });
  }
  recoveryDiagnostics() {
    return collectRecoveryDiagnostics(this.db,{
      environment: this.environmentDescriptor(),
      maintenance: { state: this.maintenance.status().state,holding: this.maintenance.holding },
      runtime: { ...this.runtimeStatus(),hosts: Object.keys(this.options.hosts?.endpoints ?? {}) },
    });
  }
  query(type: string, payload: Record<string,Json>, viewerDeviceId?: string) {
    if (type === 'automation.preview') {
      try {
        const request = z.strictObject({
          calendar: CalendarScheduleDefinition,
          afterAt: CalendarTimestamp.optional(),
          limit: z.number().int().min(1).max(CALENDAR_LIMITS.previewSize).default(3),
        }).parse(payload);
        const afterAt = request.afterAt ?? Date.now();
        const throughAt = Math.min(afterAt + CALENDAR_LIMITS.horizonMs, MAX_CALENDAR_TIMESTAMP);
        if (throughAt <= afterAt) throw new RangeError('Preview horizon must be positive');
        const definition = validateCalendarDefinition(request.calendar);
        const preview = previewCalendar(definition, { afterAt, throughAt, limit: request.limit });
        return wire({ definition, afterAt, status: preview.status, occurrences: preview.occurrences });
      } catch (error) {
        throw new Fault('invalid_calendar', error instanceof Error ? error.message : 'Invalid calendar schedule', 400);
      }
    }
    if (type === 'workspace.files' || type === 'workspace.read') {
      const input = type === 'workspace.files' ? { ...WorkspaceFilesInput.parse(payload), path: undefined } : WorkspaceReadInput.parse(payload);
      this.db.need('task',input.taskId);
      const workspace = new WorkspaceReview(join(this.options.workspaceRoot ?? join(this.root,'workspaces'),input.taskId));
      return (input.path === undefined ? workspace.files() : workspace.read(input.path)).then(wire);
    }
    if (type === 'recovery.diagnostics') { RecoveryInput.parse(payload); return wire(this.recoveryDiagnostics()); }
    if (type === 'browser.frame') {
      const { taskId } = z.strictObject({
        taskId: z.uuid(),
        lastFrameId: z.string().min(1).max(128).optional(),
        includeImage: z.boolean().optional(),
      }).parse(payload);
      this.db.need('task',taskId);
      requireThat(this.browsers,'browser_unavailable');
      const browserId = this.browsers.sessionId(taskId);
      const visible = !viewerDeviceId || !browserId || this.browserControl?.canWatch({
        taskId, sessionId: browserId, deviceId: viewerDeviceId, expiresAt: 0,
      });
      return (visible ? this.browsers.viewStatus(taskId) : Promise.resolve({
        session: { state: 'idle' }, sessionId: browserId, tabs: [],
      })).then(frame => {
        const open = this.browsers?.listOpen() ?? [];
        const otherOpenBrowserCount = open.filter(item => item.taskId !== taskId).length;
        return wire({
          ...frame,
          control: this.browserControl?.status(taskId) ?? null,
          controlEpoch: this.browserControl?.epoch ?? null,
          openBrowserCount: open.length,
          otherOpenBrowserCount,
          serverNow: Date.now(),
        });
      });
    }
    if (type === 'environment') return wire(this.environmentDescriptor());
    if (type === 'runtime') return wire({ ...this.runtimeStatus(), sharedMemory: true });
    if (type === 'update.status') return wire(this.updater.status());
    if (type === 'models' && this.options.inference) {
      const base = this.options.inference.baseUrl.replace(/\/v1\/?$/,'');
      return fetch(`${base}/api/tags`,{ signal: AbortSignal.timeout(10000),redirect: 'error' }).then(async response => {
        requireThat(response.ok,'model_catalogue_unavailable');
        const result = z.object({ models: z.array(z.object({ name: z.string() })) }).parse(await response.json());
        return wire({ models: result.models.map(model => model.name),defaultModel: this.options.inference?.model });
      });
    }
    if (type === 'snapshot') return wire(this.db.snapshot(publicKinds));
    if (type === 'events') {
      const page = this.db.events(z.number().int().parse(payload.after),200);
      return wire({ events: page.filter(event => publicKinds.includes(z.object({ kind: z.string() }).parse(event.payload).kind)),nextCursor: page.at(-1)?.feedCursor ?? payload.after,hasMore: page.length === 200 });
    }
    if (type === 'tools') {
      const { taskId } = z.strictObject({ taskId: z.string().optional() }).parse(payload);
      return wire(taskId !== undefined ? this.gate(taskId).catalogue() : this.toolCatalogue());
    }
    throw new Fault('unknown_query','Unsupported query',400);
  }
  softDrain(ttlMs?: number) {
    return this.maintenance.startSoftDrain(ttlMs);
  }
  cancelSoftDrain() {
    return this.maintenance.cancelSoftDrain();
  }
  async waitForDispatches() {
    await Promise.allSettled([...this.inFlightDispatches]);
  }
  async close() {
    this.closing = true;
    for (const [taskId, gate] of this.gates) gate.stop(taskId);
    await Promise.allSettled([...this.runtimes].map(([taskId, runtime]) => runtime.abort(taskId)));
    await Promise.allSettled([...this.runtimeJobs, ...this.drains, ...this.inFlightDispatches]);
    await this.closeBrowsers();
    this.live.close();
  }
  async closeBrowsers() {
    await this.browsers?.close();
    await this.browserControl?.close();
  }
  private syncRunningTask(taskId: string) {
    if (!this.db.db.isOpen) return;
    const current = this.db.get<Task>('task', taskId);
    if (!current || ['paused', 'cancelled', 'completed', 'waiting_for_approval'].includes(current.data.state)) return;
    if (current.data.state !== 'running' || current.data.blocker !== null) {
      this.db.put('task', taskId, current.revision, { ...current.data, state: 'running', blocker: null }, 'run.synced');
    }
  }
  private reconcileRunningTasks() {
    if (!this.db.db.isOpen) return;
    for (const [taskId, runtime] of this.runtimes) {
      if (runtime.isRunning(taskId)) {
        const current = this.db.get<Task>('task', taskId);
        if (current && current.data.state === 'interrupted') {
          this.db.put('task', taskId, current.revision, { ...current.data, state: 'running', blocker: null }, 'run.synced');
        }
      }
    }
  }
  private async stopActiveRunForRestart(taskId: string): Promise<boolean> {
    const runtime = this.runtimes.get(taskId);
    const gate = this.gates.get(taskId);
    if (!runtime?.isActive(taskId) && !gate?.isActive(taskId)) return true;
    const prevRun = this.activeRuns.get(taskId);
    if (prevRun) this.supersededRuns.add(prevRun);
    if (runtime?.isActive(taskId)) {
      await runtime.abort(taskId);
    } else gate?.stop(taskId);
    if (prevRun) await Promise.race([prevRun.catch(() => {}), delay(2000)]);
    for (let attempt = 0; attempt < 30 && (runtime?.isActive(taskId) || gate?.isActive(taskId)); attempt++) {
      await delay(25);
    }
    if (runtime?.isActive(taskId)) {
      await runtime.probe(taskId);
    }
    return !runtime?.isActive(taskId) && !gate?.isActive(taskId);
  }
  private holdStoppedTask(taskId: string, blocker: string | null) {
    const task = this.db.get<Task>('task', taskId);
    if (task && ['running', 'reconciling'].includes(task.data.state) && !this.runtimes.get(taskId)?.isRunning(taskId)) {
      this.db.put('task', taskId, task.revision, { ...task.data, state: blocker ? 'interrupted' : 'paused', blocker });
    }
  }
  private resumePrompt(taskId: string, task: Task, override: Json | undefined, instruction?: Json): string {
    if (typeof override === 'string' && override.trim()) return override.trim();
    const hasNewInstruction = typeof instruction === 'string';
    const latest = hasNewInstruction ? instruction : (this.tasks.latestInstruction(taskId) ?? task.goal);
    const browserOpen = this.browsers?.isOpen(taskId);
    const hasSession = !!this.db.get('pi_session', taskId);
    if (!hasSession && !browserOpen) return latest;
    const resume = browserOpen
      ? 'The owner resumed the task. Call browser.observe before acting, then continue without repeating completed side effects.'
      : 'The owner resumed the task. Review progress and continue without repeating completed side effects.';
    if (hasSession && !hasNewInstruction && task.instructionSequence <= 1) return resume;
    const withInstruction = `${resume}\n\nLatest owner instruction\n${latest}`;
    return withInstruction.length <= 20000 ? withInstruction : latest;
  }
  private runPi(taskId: string, prompt: string, selection?: ModelRef) {
    const task = this.db.need<Task>('task',taskId);
    const worker = this.options.worker;
    requireThat(worker, 'pi_worker_unavailable');
    const runtime = this.runtimes.get(taskId) ?? new RemotePiRuntime(this.db,this.gate(taskId),worker,this.live, (tId, obs) => this.browsers?.consumeVision(tId, obs) ?? null);
    this.runtimes.set(taskId,runtime);
    if (runtime.isRunning(taskId)) {
      this.syncRunningTask(taskId);
      return;
    }
    const pending = runtime.run(taskId,prompt,selection ?? { providerId: task.data.provider ?? 'outpost-ollama', modelId: task.data.model ?? this.options.inference?.model ?? '' });
    this.runtimeJobs.add(pending);
    this.activeRuns.set(taskId, pending);
    void pending.catch(error => {
      if (this.supersededRuns.has(pending) || this.activeRuns.get(taskId) !== pending) return;
      if (error instanceof Fault && error.code === 'pi_already_running' && runtime.isRunning(taskId)) {
        this.syncRunningTask(taskId);
        return;
      }
      const current = this.db.need<Task>('task',taskId);
      if (current.data.runId === task.data.runId && !['paused','cancelled','completed'].includes(current.data.state)) {
        const blocker = error instanceof Fault && error.code === 'pi_already_running'
          ? 'Previous run is still finishing on the worker. Wait a moment and try again.'
          : `Pi run failed: ${String(error).slice(0,800)}`;
        this.db.put('task',taskId,current.revision,{ ...current.data,state: 'interrupted',blocker });
      }
    }).finally(() => {
      this.runtimeJobs.delete(pending);
      this.supersededRuns.delete(pending);
      if (this.activeRuns.get(taskId) === pending) this.activeRuns.delete(taskId);
      this.evictIfTerminal(taskId);
      if (!this.closing && this.db.db.isOpen && this.db.get<Task>('task', taskId)?.data.state === 'queued') {
        void this.drain().catch(() => {});
      }
    });
  }
  private drainQueuedFollowUps(blockedTasks: Set<string>) {
    if (this.closing || !this.dispatchEnabled || this.maintenance.holding || !this.options.worker) return;
    const seenTasks = new Set<string>();
    const steeringTasks = new Set(
      this.db.list<QueueItem>('queue_item')
        .filter(item => item.data.state === 'steering')
        .map(item => item.data.taskId),
    );
    for (const head of this.queue.listAllQueued()) {
      const taskId = head.data.taskId;
      if (seenTasks.has(taskId)) continue;
      seenTasks.add(taskId);
      if (blockedTasks.has(taskId) || steeringTasks.has(taskId) || this.restartingTasks.has(taskId)) continue;
      const task = this.db.get<Task>('task', taskId);
      if (!task || ['cancelled', 'completed'].includes(task.data.state)) {
        this.queue.clearAllForTask(taskId);
        continue;
      }
      if (task.data.state !== 'verifying') continue;
      if (this.runtimes.get(taskId)?.isActive(taskId)) continue;
      if (this.hasPendingOrDispatchingAction(taskId)) continue;
      if (this.isBrowserHeld(taskId)) continue;
      if (this.hasPendingTaskOutbox(taskId)) continue;
      const dispatched = this.queue.dispatch(head.id, {
        delivery: 'follow_up',
        setTaskRunning: true,
        resolveNotices: () => this.resolveBrowserNotices(taskId, 'owner_steered'),
      });
      if (!dispatched) continue;
      blockedTasks.add(taskId);
      this.runPi(taskId, dispatched.item.text, dispatched.modelRef);
    }
  }
  drain() {
    const pending = this.drainWork();
    this.drains.add(pending);
    void pending.then(() => this.drains.delete(pending), () => this.drains.delete(pending));
    return pending;
  }
  private quarantinePoisonOutbox(key: string, topic: string, error: unknown) {
    const reason = formatErrorForLog(error);
    console.error(`Quarantined poison outbox row (${key}, ${topic}):`, reason);
    try {
      this.db.db.prepare("UPDATE outbox SET state='unknown' WHERE id=? AND state IN ('pending','claimed')").run(key);
      const existingDeadLetter = this.db.get('outbox_dead_letter', key);
      if (!existingDeadLetter) {
        this.db.put('outbox_dead_letter', key, 0, { topic, failedAt: now(), error: reason }, 'outbox.quarantined');
      }
      const failed = this.db.get('operation', key);
      if (failed && failed.data.state !== 'unknown') {
        this.db.put('operation', key, failed.revision, { ...failed.data, state: 'unknown', error: reason });
      }
    } catch (quarantineError) {
      console.error('Failed to persist poison outbox quarantine:', formatErrorForLog(quarantineError));
    } finally {
      this.unsettledRetries.delete(key);
    }
  }
  private scheduleUnsettledRetry(key: string, taskId: string, topic: string) {
    const previous = this.unsettledRetries.get(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const backoffMs = Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6));
    const alerted = previous?.alerted ?? false;
    const entry = { attempts, nextAttemptAt: Date.now() + backoffMs, alerted };
    if (attempts >= 5 && !entry.alerted) {
      entry.alerted = true;
      console.error(`Outbox row ${key} (${topic}) for task ${taskId} remains unsettled after ${attempts} attempts; backing off ${backoffMs}ms`);
    }
    this.unsettledRetries.set(key, entry);
  }
  private launchActionDispatch(key: string, actionId: string) {
    const work = (async () => {
      try {
        const action = this.db.need<Action>('action', actionId);
        await this.gate(action.data.taskId).dispatch(actionId);
        if (!this.db.db.isOpen) return;
        this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=?").run(key);
        const finished = this.db.get('operation', key);
        if (finished) this.db.put('operation', key, finished.revision, { ...finished.data, state: 'handled' });
      } catch (error) {
        if (!this.db.db.isOpen) return;
        this.db.db.prepare("UPDATE outbox SET state='unknown' WHERE id=?").run(key);
        const failed = this.db.get('operation', key);
        if (failed) this.db.put('operation', key, failed.revision, { ...failed.data, state: 'unknown', error: error instanceof Fault ? error.code : 'Operation failed; reconcile before retry' });
      }
    })();
    this.inFlightDispatches.add(work);
    const finish = () => {
      this.jobs.delete(key);
      this.inFlightDispatches.delete(work);
      this.evictTerminalTasks();
    };
    void work.then(finish, finish).catch(() => {});
  }
  private async drainWork() {
    if (this.closing || !this.dispatchEnabled || this.maintenance.holding) return;
    try {
      this.reconcileRunningTasks();
      expireDueApprovals(this.db);
      const PAGE_SIZE = 50;
      const MAX_SCAN_ROWS = 2000;
      const pageStmt = this.db.db.prepare(
        "SELECT rowid,id,topic,payload,created_at FROM outbox WHERE state='pending' AND topic!='notice' AND (? IS NULL OR created_at > ? OR (created_at = ? AND rowid > ?)) ORDER BY created_at ASC, rowid ASC LIMIT ?",
      );
      const blockedTasks = new Set<string>();
      let cursorCreatedAt: string | null = null;
      let cursorRowId: number | null = null;
      let scanned = 0;
      while (scanned < MAX_SCAN_ROWS && !this.closing && this.dispatchEnabled && !this.maintenance.holding) {
        const rows: Record<string, SQLOutputValue>[] = pageStmt.all(cursorCreatedAt, cursorCreatedAt, cursorCreatedAt, cursorRowId, PAGE_SIZE);
        if (rows.length === 0) break;
        const last = rows[rows.length - 1]!;
        cursorCreatedAt = String(last.created_at);
        cursorRowId = Number(last.rowid);
        scanned += rows.length;
        for (const row of rows) {
          if (this.closing || !this.dispatchEnabled || this.maintenance.holding) break;
          const key = String(row.id), topic = String(row.topic);
          if (this.jobs.has(key) || topic === 'notice') continue;
          let data: Record<string, Json>;
          try {
            data = z.record(z.string(),z.json()).parse(JSON.parse(String(row.payload)));
          } catch (error) {
            this.quarantinePoisonOutbox(key, topic, error);
            continue;
          }
          const restartTaskId = ['queue.steer', 'task.resume'].includes(topic) && typeof data.taskId === 'string' ? data.taskId : undefined;
          if (typeof data.taskId === 'string' && this.restartingTasks.has(data.taskId)
              && ['queue.steer', 'task.steer', 'task.run', 'task.resume'].includes(topic)) continue;
          if (topic === 'action.dispatch') {
            if (typeof data.actionId !== 'string' || !data.actionId) {
              this.quarantinePoisonOutbox(key, topic, new Fault('invalid_outbox_payload', 'Missing actionId', 400));
              continue;
            }
            if (this.inFlightDispatches.size >= Coordinator.MAX_CONCURRENT_DISPATCHES) continue;
          }
          if (topic === 'task.steer') {
            if (typeof data.taskId !== 'string' || typeof data.text !== 'string') {
              this.quarantinePoisonOutbox(key, topic, new Fault('invalid_outbox_payload', 'Invalid task.steer payload', 400));
              continue;
            }
            const taskId = data.taskId, runtime = this.runtimes.get(taskId);
            const task = this.db.get<Task>('task', taskId);
            if (!task) {
              this.quarantinePoisonOutbox(key, topic, new Fault('not_found', 'Task not found for task.steer', 404));
              continue;
            }
            if (blockedTasks.has(taskId)) continue;
            if (!runtime?.isActive(taskId) && task.data.state === 'waiting_for_approval') { blockedTasks.add(taskId); continue; }
            if (this.isBrowserHeld(taskId)) { blockedTasks.add(taskId); continue; }
            let parsedModelRef: ModelRef | undefined;
            if (data.modelRef) {
              try {
                parsedModelRef = ModelRef.parse(data.modelRef);
              } catch (error) {
                this.quarantinePoisonOutbox(key, topic, error);
                continue;
              }
            }
            if (runtime?.isActive(taskId)) {
              const retry = this.unsettledRetries.get(key);
              if (retry && Date.now() < retry.nextAttemptAt) { blockedTasks.add(taskId); continue; }
              if (runtime.state(taskId) !== 'needs_attention' && !runtime.canSteer(parsedModelRef)) {
                blockedTasks.add(taskId); continue;
              }
            } else {
              this.unsettledRetries.delete(key);
            }
          }
          if (topic === 'queue.steer') {
            if (typeof data.taskId !== 'string' || typeof data.queueItemId !== 'string') {
              this.quarantinePoisonOutbox(key, topic, new Fault('invalid_outbox_payload', 'Invalid queue.steer payload', 400));
              continue;
            }
            const taskId = data.taskId, queueItemId = data.queueItemId;
            const item = this.db.get<QueueItem>('queue_item', queueItemId);
            if (!item || item.data.state !== 'steering' || (data.revision !== undefined && item.revision !== data.revision)) {
              this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=? AND state='pending'").run(key);
              this.unsettledRetries.delete(key);
              continue;
            }
            const task = this.db.get<Task>('task', taskId);
            if (!task || ['cancelled', 'completed'].includes(task.data.state)) {
              this.queue.clearAllForTask(taskId);
              this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=? AND state='pending'").run(key);
              this.unsettledRetries.delete(key);
              continue;
            }
            if (blockedTasks.has(taskId)) continue;
            if (this.isBrowserHeld(taskId)) {
              this.queue.revertSteering(queueItemId, 'Hand back browser control before steering.');
              this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=? AND state='pending'").run(key);
              this.unsettledRetries.delete(key);
              continue;
            }
            const runtime = this.runtimes.get(taskId);
            const gate = this.gates.get(taskId);
            if (task.data.state === 'waiting_for_approval') {
              this.queue.revertSteering(queueItemId, 'Review the pending approval before steering.');
              this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=? AND state='pending'").run(key);
              this.unsettledRetries.delete(key);
              continue;
            }
            if (runtime?.isActive(taskId) || gate?.isActive(taskId)) {
              const retry = this.unsettledRetries.get(key);
              if (retry && Date.now() < retry.nextAttemptAt) { blockedTasks.add(taskId); continue; }
            } else {
              this.unsettledRetries.delete(key);
            }
          }
          if (topic === 'task.run' || topic === 'task.resume') {
            if (typeof data.taskId !== 'string' || !data.taskId) {
              this.quarantinePoisonOutbox(key, topic, new Fault('invalid_outbox_payload', 'Missing taskId', 400));
              continue;
            }
            const taskId = data.taskId;
            if (blockedTasks.has(taskId)) continue;
            const runtime = this.runtimes.get(taskId);
            const gate = this.gates.get(taskId);
            if (runtime?.isActive(taskId) || gate?.isActive(taskId)) {
              const retry = this.unsettledRetries.get(key);
              if (retry && Date.now() < retry.nextAttemptAt) { blockedTasks.add(taskId); continue; }
            } else {
              this.unsettledRetries.delete(key);
            }
          }
          if (!this.db.db.prepare("UPDATE outbox SET state='claimed' WHERE id=? AND state='pending'").run(key).changes) continue;
          this.jobs.add(key);
          const operation = this.db.get('operation',key);
          if (operation) this.db.put('operation',key,operation.revision,{ ...operation.data,state: 'running' });
          if (topic === 'action.dispatch') {
            this.launchActionDispatch(key, String(data.actionId));
            continue;
          }
          if (restartTaskId) this.restartingTasks.add(restartTaskId);
          try {
            if (topic === 'action.propose') await this.gate(String(data.taskId)).propose(String(data.taskId),String(data.tool),data.arguments,String(data.operationId));
            else if (topic === 'task.pause' || topic === 'task.cancel') {
              const taskId = String(data.taskId);
              const task = this.db.get<Task>('task', taskId);
              const expectedState = topic === 'task.pause' ? 'paused' : 'cancelled';
              if (task && task.data.state === expectedState && (!data.runId || data.runId === task.data.runId)) {
                await this.runtimes.get(taskId)?.abort(taskId);
              }
            }
            else if (topic === 'queue.steer') {
              const taskId = String(data.taskId);
              const queueItemId = String(data.queueItemId);
              const item = this.db.get<QueueItem>('queue_item', queueItemId);
              if (item && item.data.state === 'steering') {
                // Steering always stops any active or frozen run cleanly, then restarts with the
                // steered prompt on the chosen model using the saved session history.
                const settled = await this.stopActiveRunForRestart(taskId);
                const currentItem = this.db.get<QueueItem>('queue_item', queueItemId);
                if (currentItem?.revision !== item.revision || currentItem.data.state !== 'steering') {
                  if (!this.queue.list(taskId).some(candidate => candidate.data.state === 'steering')) {
                    this.holdStoppedTask(taskId, settled ? null : 'Previous run did not stop in time. Check its outstanding work and try again.');
                  }
                } else {
                  if (!settled) {
                    const prevAttempts = this.unsettledRetries.get(key)?.attempts ?? 0;
                    if (prevAttempts + 1 >= Coordinator.MAX_STEER_SETTLE_RETRIES) {
                      const blocker = 'Previous run did not stop in time. Check its outstanding work and try again.';
                      this.queue.revertSteering(queueItemId, blocker);
                      this.holdStoppedTask(taskId, blocker);
                    } else {
                      this.db.db.prepare("UPDATE outbox SET state='pending' WHERE id=?").run(key);
                      this.scheduleUnsettledRetry(key, taskId, topic);
                      blockedTasks.add(taskId);
                      continue;
                    }
                  } else {
                    this.requireSteerAvailable(taskId, this.db.need<Task>('task', taskId).data);
                    if (this.closing) {
                      this.queue.revertSteering(queueItemId);
                    } else if (this.options.worker) {
                      const dispatched = this.queue.dispatch(queueItemId, {
                        delivery: 'steer',
                        setTaskRunning: true,
                        resolveNotices: () => this.resolveBrowserNotices(taskId, 'owner_steered'),
                      });
                      if (dispatched) {
                        const browserPrompt = `${dispatched.item.text}\n\n[The remote Chrome browser is still open. Call browser.observe before acting.]`;
                        const prompt = this.browsers?.isOpen(taskId) && browserPrompt.length <= 20000 ? browserPrompt : dispatched.item.text;
                        blockedTasks.add(taskId);
                        this.runPi(taskId, prompt, dispatched.modelRef);
                      }
                    } else {
                      this.queue.dispatch(queueItemId, { delivery: 'steer', setTaskRunning: false });
                    }
                  }
                }
              }
            }
            else if (topic === 'task.steer') {
              const taskId = String(data.taskId);
              const runtime = this.runtimes.get(taskId);
              let steered = false;
              if (runtime?.state(taskId) === 'needs_attention') {
                await runtime.probe(taskId);
                if (runtime.isActive(taskId)) {
                  this.db.db.prepare("UPDATE outbox SET state='pending' WHERE id=?").run(key);
                  this.scheduleUnsettledRetry(key, taskId, topic);
                  blockedTasks.add(taskId);
                  continue;
                }
              } else if (runtime?.isActive(taskId)) {
                try {
                  await runtime.steer(taskId, String(data.text));
                  steered = true;
                } catch (error) {
                  const ended = error instanceof ManagementError && ['worker_not_running', 'worker_run_unavailable'].includes(error.code);
                  if (!ended) throw error;
                  if (runtime.isActive(taskId)) {
                    // Run finished on the worker while coordinator poll is settling; retry with backoff.
                    this.db.db.prepare("UPDATE outbox SET state='pending' WHERE id=?").run(key);
                    this.scheduleUnsettledRetry(key, taskId, topic);
                    blockedTasks.add(taskId);
                    continue;
                  }
                }
              }
              if (!steered && this.options.worker) {
                const task = this.db.need<Task>('task',taskId);
                if (!['cancelled','completed'].includes(task.data.state)) {
                  const wasPaused = task.data.state === 'paused';
                  const modelRef = data.modelRef ? ModelRef.parse(data.modelRef) : undefined;
                  this.db.put('task',taskId,task.revision,{
                    ...task.data,
                    state: 'running',
                    blocker: null,
                    ...(modelRef ? { provider: modelRef.providerId, model: modelRef.modelId } : {}),
                  });
                  this.resolveBrowserNotices(taskId, 'owner_steered');
                  const prompt = wasPaused && this.browsers?.isOpen(taskId)
                    ? `${String(data.text)}\n\n[Note: The remote Chrome browser is still open. Call browser.observe first to inspect the current screen, active tab, and URL before acting.]`
                    : String(data.text);
                  blockedTasks.add(taskId);
                  this.runPi(taskId,prompt,modelRef);
                }
              }
            }
            else if (topic === 'task.run' || topic === 'task.resume') {
              const taskId = String(data.taskId), task = this.db.need<Task>('task',taskId);
              if (task.data.state === 'queued' && (!data.runId || data.runId === task.data.runId)) {
                if (!this.options.worker) this.db.put('task',taskId,task.revision,{ ...task.data,state: 'waiting_for_capacity',blocker: 'Configure a Pi worker and select a model. Local tools can be proposed explicitly.' });
                else {
                  const runtime = this.runtimes.get(taskId);
                  const gate = this.gates.get(taskId);
                  const resumeModelRef = data.modelRef ? ModelRef.parse(data.modelRef) : undefined;
                  const forceRestart = topic === 'task.resume';
                  if (!forceRestart && runtime?.isRunning(taskId)) {
                    this.syncRunningTask(taskId);
                  } else {
                    if (forceRestart && (runtime?.isActive(taskId) || gate?.isActive(taskId))) {
                      await this.stopActiveRunForRestart(taskId);
                    } else if (runtime?.state(taskId) === 'needs_attention') {
                      await runtime.probe(taskId);
                    }
                    const current = this.db.need<Task>('task', taskId);
                    if (this.closing || current.data.state !== 'queued' || current.data.runId !== task.data.runId) {
                      this.unsettledRetries.delete(key);
                    } else if (!forceRestart && runtime?.isRunning(taskId)) {
                      this.syncRunningTask(taskId);
                    } else if (runtime?.isActive(taskId) || gate?.isActive(taskId)) {
                      if (forceRestart && (this.unsettledRetries.get(key)?.attempts ?? 0) + 1 >= Coordinator.MAX_STEER_SETTLE_RETRIES) {
                        this.db.put('task', taskId, current.revision, { ...current.data, state: 'interrupted', blocker: 'The previous run did not stop in time. Check its outstanding work and try again.' });
                      } else {
                        this.db.db.prepare("UPDATE outbox SET state='pending' WHERE id=?").run(key);
                        this.scheduleUnsettledRetry(key, taskId, topic);
                        blockedTasks.add(taskId);
                        continue;
                      }
                    } else {
                      this.tasks.claim(taskId,'pi-server-worker');
                      const prompt = forceRestart ? this.resumePrompt(taskId, current.data, data.resumePrompt, data.resumeInstruction) : current.data.goal;
                      blockedTasks.add(taskId);
                      this.runPi(taskId,prompt,resumeModelRef);
                    }
                  }
                }
              }
            }
            this.unsettledRetries.delete(key);
            this.db.db.prepare("UPDATE outbox SET state='done' WHERE id=?").run(key);
            const finished = this.db.get('operation',key);
            if (finished) this.db.put('operation',key,finished.revision,{ ...finished.data,state: 'handled' });
          } catch (error) {
            this.unsettledRetries.delete(key);
            if (topic === 'queue.steer' && typeof data.queueItemId === 'string') {
              this.queue.revertSteering(data.queueItemId, error instanceof Fault ? error.code : 'Steer failed; try again');
            }
            this.db.db.prepare("UPDATE outbox SET state='unknown' WHERE id=?").run(key);
            const failed = this.db.get('operation',key);
            if (failed) this.db.put('operation',key,failed.revision,{ ...failed.data,state: 'unknown',error: error instanceof Fault ? error.code : 'Operation failed; reconcile before retry' });
          }
          finally {
            this.jobs.delete(key);
            if (restartTaskId) this.restartingTasks.delete(restartTaskId);
          }
        }
        if (rows.length < PAGE_SIZE) break;
      }
      this.drainQueuedFollowUps(blockedTasks);
    } finally {
      this.evictTerminalTasks();
    }
  }
}
