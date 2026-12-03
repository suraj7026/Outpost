import { randomBytes } from 'node:crypto';
import { Ledger } from '../core/ledger.js';
import { Fault, requireThat, id } from '../core/contracts.js';
import { BrowserSessions } from './sessions.js';
import { BrowserControlRequest } from './control-contracts.js';
import { googleSearchChallengeMessage, isGoogleSearchChallenge } from './challenge.js';
import type { TaskInstruction } from '../tasks/tasks.js';

interface ReleaseOptions {
  resume?: boolean;
  note?: string;
  instruction?: TaskInstruction;
}

interface Lease {
  taskId: string;
  leaseId: string;
  holder: string;
  state: 'pending' | 'human' | 'releasing' | 'released' | 'expired';
  expiresAt: number;
}

export interface BrowserStreamTicket {
  taskId: string;
  deviceId: string;
  sessionId: string;
  tabId?: string;
  expiresAt: number;
}

/** Device input never enters the durable command/action ledger. */
export class BrowserControl {
  private leases = new Map<string, Lease>();
  private taskLocks = new Map<string, Promise<void>>();
  private requests = new Map<string, number>();
  private streamTickets = new Map<string, BrowserStreamTicket>();
  private transitions = new Set<Promise<void>>();
  readonly epoch = id();
  private timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private db: Ledger,
    private sessions: BrowserSessions,
    private pause: (taskId: string) => void,
    private stopPi: (taskId: string) => Promise<void>,
    private leaseMs = 180_000,
    private resumeTask?: (taskId: string, prompt: string, instruction?: TaskInstruction) => boolean,
    private onReleased?: (taskId: string) => void,
  ) {
    for (const row of db.list('browser_control')) {
      if (['pending', 'human', 'releasing'].includes(String(row.data.state))) {
        db.put('browser_control', row.id, row.revision, { ...row.data, state: 'expired', expiresAt: 0 });
      }
    }
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const lease of this.leases.values()) this.expire(lease);
      for (const [token, ticket] of this.streamTickets) {
        if (ticket.expiresAt <= now) this.streamTickets.delete(token);
      }
    }, 1000);
    this.timer.unref();
  }

  private async withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.taskLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.taskLocks.set(taskId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.taskLocks.get(taskId) === tail) {
        this.taskLocks.delete(taskId);
      }
    }
  }

  private publish(lease: Lease) {
    const previous = this.db.get('browser_control', lease.taskId);
    this.db.put('browser_control', lease.taskId, previous?.revision ?? 0, { ...lease }, 'browser.control_changed');
  }

  private background(work: Promise<void>) {
    this.transitions.add(work);
    void work.finally(() => this.transitions.delete(work));
  }

  private expire(lease: Lease) {
    if (
      ['pending', 'human'].includes(lease.state) &&
      (lease.expiresAt <= Date.now() || !this.sessions.isOpen(lease.taskId) || this.db.get('device', lease.holder)?.data.revoked !== false)
    ) {
      this.end(lease, 'expired');
    }
  }

  private async finishEnd(lease: Lease, state: 'released' | 'expired', options?: ReleaseOptions): Promise<boolean> {
    let stopSucceeded = false;
    try {
      await this.sessions.setOwnerControl(lease.taskId, false);
      try {
        await this.sessions.settled(lease.taskId);
      } catch {
        // Proceed with cleanup even if the in-flight browser action threw
      }
      await this.stopPi(lease.taskId);
      stopSucceeded = true;
    } catch {
      stopSucceeded = false;
    } finally {
      // Unconditionally release session fence and transition out of 'releasing' so control can never wedge permanently.
      this.sessions.release(lease.taskId);
      lease.state = stopSucceeded ? state : 'expired';
      lease.expiresAt = 0;
      this.publish(lease);
    }

    if (stopSucceeded && state === 'released') {
      this.sessions.clearHumanWait(lease.taskId);
      try {
        if (options?.resume) {
          const noteSuffix = options.note ? ` Owner note: ${options.note}` : '';
          const prompt = `The owner has returned browser control.${noteSuffix} Call browser.observe first to inspect the current screen, active tab, and URL, then continue the task from where it left off without repeating completed side effects.`;
          return this.resumeTask?.(lease.taskId, prompt, options.instruction) ?? false;
        } else {
          this.onReleased?.(lease.taskId);
        }
      } catch {
        // Post-release notification errors must not revert lease state back to 'releasing'
      }
    }
    return false;
  }

  private end(lease: Lease, state: 'released' | 'expired', options?: ReleaseOptions) {
    if (!['pending', 'human'].includes(lease.state)) return;
    lease.state = 'releasing';
    this.publish(lease);
    this.background(this.finishEnd(lease, state, options).then(() => {}));
  }

  status(taskId: string) {
    const lease = this.leases.get(taskId);
    if (lease) {
      this.expire(lease);
      return { ...lease };
    }
    return this.db.get('browser_control', taskId)?.data ?? null;
  }

  /** Every human page action rechecks the current lease at dispatch. */
  canInput(taskId: string, deviceId: string): boolean {
    const lease = this.leases.get(taskId);
    if (!lease) return false;
    this.expire(lease);
    return lease.holder === deviceId && lease.state === 'human' && lease.expiresAt > Date.now();
  }

  canWatch(ticket: BrowserStreamTicket): boolean {
    if (this.closed || this.sessions.sessionId(ticket.taskId) !== ticket.sessionId ||
        this.db.get('device', ticket.deviceId)?.data.revoked !== false) return false;
    const lease = this.leases.get(ticket.taskId);
    if (!lease) return true;
    this.expire(lease);
    return !['pending', 'human', 'releasing'].includes(lease.state) || lease.holder === ticket.deviceId;
  }

  consumeStreamTicket(token: string): BrowserStreamTicket {
    requireThat(!this.closed && /^[a-f0-9]{64}$/.test(token), 'invalid_browser_stream_ticket');
    const ticket = this.streamTickets.get(token);
    this.streamTickets.delete(token);
    requireThat(ticket && ticket.expiresAt > Date.now() && this.canWatch(ticket), 'invalid_browser_stream_ticket');
    return ticket;
  }

  revoke(deviceId: string) {
    for (const lease of this.leases.values()) {
      if (lease.holder === deviceId) this.end(lease, 'expired');
    }
    for (const [token, ticket] of this.streamTickets) {
      if (ticket.deviceId === deviceId) this.streamTickets.delete(token);
    }
  }

  async request(deviceId: string, input: unknown) {
    requireThat(!this.closed, 'browser_request_expired');
    requireThat(this.db.need('device', deviceId).data.revoked === false, 'revoked_device');
    const request = BrowserControlRequest.parse(input);
    requireThat(request.epoch === this.epoch, 'browser_request_expired');
    if ('taskId' in request) {
      this.db.need('task', request.taskId);
    }
    const now = Date.now();
    for (const [key, until] of this.requests) {
      if (until <= now) this.requests.delete(key);
    }
    const key = `${deviceId}:${request.requestId}`;
    requireThat(!this.requests.has(key), 'browser_request_replayed', 'Input is never replayed. Inspect the current page before acting again.');
    requireThat(this.requests.size < 20_000, 'browser_request_capacity');
    this.requests.set(key, now + 600_000);

    if (request.type === 'close_others' || request.type === 'close_all') {
      const exceptTaskId = request.type === 'close_others' ? request.taskId : undefined;
      for (const lease of this.leases.values()) this.expire(lease);
      const result = await this.sessions.closeIdle({
        ...(exceptTaskId ? { exceptTaskId } : {}),
        canCloseHeld: taskId => {
          const lease = this.leases.get(taskId);
          return !lease || lease.holder === deviceId || ['released', 'expired'].includes(lease.state);
        },
        reason: request.type === 'close_others' ? 'Closed idle browser from another chat' : 'Closed by owner',
      });
      for (const closedId of result.closedTaskIds) {
        const lease = this.leases.get(closedId);
        if (lease && ['pending', 'human', 'releasing'].includes(lease.state)) {
          lease.state = 'released';
          lease.expiresAt = 0;
          this.publish(lease);
        }
      }
      return {
        closedCount: result.closedTaskIds.length,
        closedTaskIds: result.closedTaskIds,
        skippedCount: result.skippedCount,
        remainingCount: result.remainingCount,
        serverNow: Date.now(),
      };
    }

    if (request.type === 'open') {
      return this.withTaskLock(request.taskId, async () => {
        const previous = this.leases.get(request.taskId);
        if (previous) this.expire(previous);
        if (previous && ['pending', 'human'].includes(previous.state) && previous.holder !== deviceId) {
          requireThat(false, 'browser_control_held');
        }
        requireThat(!previous || previous.state !== 'releasing', 'browser_control_held');
        const existing = this.sessions.sessionId(request.taskId);
        if (existing) return { opened: true, sessionId: existing, serverNow: Date.now() };
        if (request.layout && request.width && request.height) {
          this.sessions.rememberViewport(request.layout, request.width, request.height);
        }
        const session = await this.sessions.openForHuman(request.taskId, undefined, {
          ...(request.width ? { width: request.width } : {}),
          ...(request.height ? { height: request.height } : {}),
        });
        const readyNow = Date.now();
        this.sessions.reserve(request.taskId);
        try {
          this.pause(request.taskId);
        } catch (error) {
          this.sessions.release(request.taskId);
          throw error;
        }
        const lease: Lease = { taskId: request.taskId, leaseId: id(), holder: deviceId, state: 'pending', expiresAt: readyNow + this.leaseMs };
        this.leases.set(request.taskId, lease);
        this.publish(lease);
        await this.sessions.settled(request.taskId);
        try {
          await this.stopPi(request.taskId);
          this.expire(lease);
          if (lease.state === 'pending') {
            this.sessions.refreshObservation(lease.taskId);
            await this.sessions.setOwnerControl(lease.taskId, true);
            this.expire(lease);
            if (lease.state !== 'pending') return { ...lease, opened: true, sessionId: session.sessionId, serverNow: Date.now() };
            lease.state = 'human';
            lease.expiresAt = Date.now() + this.leaseMs;
            this.publish(lease);
          }
        } catch {
          this.end(lease, 'expired');
        }
        if (request.url && lease.state === 'human') {
          const active = (await this.sessions.viewStatus(request.taskId)).tabs.find(tab => tab.active);
          if (active) {
            await this.sessions.humanInput(request.taskId, deviceId, session.sessionId, active.tabId, undefined,
              { action: 'navigate', url: request.url }, () => this.canInput(request.taskId, deviceId));
          }
        }
        return { ...lease, opened: true, sessionId: session.sessionId, serverNow: Date.now() };
      });
    }

    if (request.type === 'close') {
      return this.withTaskLock(request.taskId, async () => {
        const previous = this.leases.get(request.taskId);
        if (previous) this.expire(previous);
        if (previous && ['pending', 'human'].includes(previous.state) && previous.holder !== deviceId) {
          requireThat(false, 'browser_control_held');
        }
        await this.sessions.stop(request.taskId, 'Closed by owner');
        if (previous && ['pending', 'human', 'releasing'].includes(previous.state)) {
          previous.state = 'released';
          previous.expiresAt = 0;
          this.publish(previous);
        }
        return { closed: true, serverNow: Date.now() };
      });
    }

    if (request.type === 'reload') {
      return this.withTaskLock(request.taskId, async () => {
        const lease = this.leases.get(request.taskId);
        if (lease) this.expire(lease);
        const held = this.sessions.isHeld(request.taskId);
        requireThat(!held || (lease?.holder === deviceId && lease.state === 'human'), 'browser_control_held');
        const result = await this.sessions.reload(request.taskId);
        const blocked = isGoogleSearchChallenge(result.url) ? googleSearchChallengeMessage : undefined;
        const resumed = Boolean(request.resume && !held && !result.crashed && !blocked);
        if (resumed) {
          this.resumeTask?.(request.taskId, 'The browser tab was reloaded cleanly. Call browser.observe first, then continue the task.');
        }
        return { ...result, resumed, ...(blocked ? { blocked } : {}), serverNow: Date.now() };
      });
    }

    if (request.type === 'stream_ticket') {
      const stream: BrowserStreamTicket = {
        taskId: request.taskId,
        deviceId,
        sessionId: request.sessionId,
        ...(request.tabId ? { tabId: request.tabId } : {}),
        expiresAt: Date.now() + 30_000,
      };
      requireThat(this.canWatch(stream), 'browser_stream_unavailable', 'This browser is closed or held by another device.');
      requireThat(this.streamTickets.size < 256, 'browser_stream_capacity');
      const ticket = randomBytes(32).toString('hex');
      this.streamTickets.set(ticket, stream);
      return { ticket, expiresAt: stream.expiresAt, serverNow: Date.now() };
    }

    if (request.type === 'take') {
      return this.withTaskLock(request.taskId, async () => {
        const previous = this.leases.get(request.taskId);
        if (previous) this.expire(previous);
        if (previous && previous.holder === deviceId && previous.state === 'human') {
          previous.expiresAt = Date.now() + this.leaseMs;
          this.publish(previous);
          return { ...previous, serverNow: Date.now() };
        }
        requireThat(!previous || ['expired', 'released'].includes(previous.state), 'browser_control_held');
        this.sessions.reserve(request.taskId);
        try {
          this.pause(request.taskId);
        } catch (error) {
          this.sessions.release(request.taskId);
          throw error;
        }
        const lease: Lease = { taskId: request.taskId, leaseId: id(), holder: deviceId, state: 'pending', expiresAt: Date.now() + this.leaseMs };
        this.leases.set(request.taskId, lease);
        this.publish(lease);
        const settleTake = async () => {
          await this.sessions.settled(request.taskId);
          try {
            await this.stopPi(request.taskId);
            this.expire(lease);
            if (lease.state === 'pending') {
              this.sessions.refreshObservation(lease.taskId);
              await this.sessions.setOwnerControl(lease.taskId, true);
              this.expire(lease);
              if (lease.state !== 'pending') return;
              lease.state = 'human';
              lease.expiresAt = Date.now() + this.leaseMs;
              const sessionId = this.sessions.sessionId(request.taskId);
              if (request.tabId && sessionId) {
                await this.sessions.humanInput(request.taskId, deviceId, sessionId, request.tabId, undefined,
                  { action: 'switch_tab' }, () => this.canInput(request.taskId, deviceId)).catch(() => {});
              }
              this.publish(lease);
            }
          } catch {
            this.end(lease, 'expired');
          }
        };
        if (this.sessions.isBusy(request.taskId)) {
          this.background(settleTake());
        } else {
          await settleTake();
        }
        return { ...lease, serverNow: Date.now() };
      });
    }

    if (request.type === 'resize') {
      const activeLease = this.leases.get(request.taskId);
      if (activeLease) this.expire(activeLease);
      const held = activeLease && ['pending', 'human', 'releasing'].includes(activeLease.state);
      if (held) {
        requireThat(activeLease.holder === deviceId, 'browser_control_held');
        if (request.leaseId !== undefined) {
          requireThat(activeLease.leaseId === request.leaseId, 'invalid_browser_lease');
        }
      }
      if (request.layout) {
        this.sessions.rememberViewport(request.layout, request.width, request.height);
      }
      requireThat(this.sessions.sessionId(request.taskId) === request.sessionId, 'browser_not_open');
      const result = await this.sessions.resize(request.taskId, request.width, request.height, request.layout);
      return { ...result, serverNow: Date.now() };
    }

    const lease = this.leases.get(request.taskId);
    if (lease) this.expire(lease);
    requireThat(
      lease && lease.holder === deviceId && lease.leaseId === request.leaseId && ['pending', 'human'].includes(lease.state),
      'invalid_browser_lease',
    );
    if (request.type === 'release') {
      requireThat(!request.instruction || request.resume === true, 'browser_instruction_requires_resume');
      return this.withTaskLock(request.taskId, async () => {
        const current = this.leases.get(request.taskId);
        if (current) this.expire(current);
        requireThat(
          current && current.holder === deviceId && current.leaseId === request.leaseId && ['pending', 'human'].includes(current.state),
          'invalid_browser_lease',
        );
        const blocked = (request.resume || current.state === 'human') && await this.sessions.hasSearchChallenge(request.taskId);
        this.expire(current);
        requireThat(['pending', 'human'].includes(current.state), 'invalid_browser_lease');
        if (blocked) {
          return { ...current, resumed: false, blocked: googleSearchChallengeMessage, serverNow: Date.now() };
        }
        const releaseOpts: ReleaseOptions = {
          ...(request.resume !== undefined ? { resume: request.resume } : {}),
          ...(request.note !== undefined ? { note: request.note } : {}),
          ...(request.instruction ? { instruction: request.instruction } : {}),
        };
        let resumed = false;
        if (!request.instruction && this.sessions.isBusy(request.taskId)) {
          this.end(current, 'released', releaseOpts);
        } else {
          current.state = 'releasing';
          this.publish(current);
          resumed = await this.finishEnd(current, 'released', releaseOpts);
        }
        return { ...current, resumed, serverNow: Date.now() };
      });
    }
    if (request.type === 'renew') {
      lease.expiresAt = Date.now() + this.leaseMs;
      this.publish(lease);
      return { ...lease, serverNow: Date.now() };
    }
    requireThat(lease.state === 'human', 'browser_handoff_pending');
    if (request.type === 'cookies_export') {
      return { cookies: await this.sessions.exportCookies(request.taskId) };
    }
    if (request.type === 'cookies_import') {
      await this.sessions.importCookies(request.taskId, request.cookies);
      return { imported: true };
    }
    try {
      return await this.sessions.humanInput(request.taskId, deviceId, request.sessionId, request.tabId, request.frameId,
        request.input, () => this.canInput(request.taskId, deviceId));
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault('browser_input_unconfirmed', 'Inspect a fresh frame before acting again.');
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.streamTickets.clear();
    for (const lease of this.leases.values()) this.end(lease, 'expired');
    await Promise.all(this.transitions);
  }
}
