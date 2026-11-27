import { randomBytes } from 'node:crypto';
import { Ledger } from '../core/ledger.js';
import { requireThat, id } from '../core/contracts.js';
import { BrowserSessions } from './sessions.js';
import { BrowserControlRequest } from './control-contracts.js';

interface Lease {
  taskId: string;
  leaseId: string;
  holder: string;
  state: 'pending' | 'human' | 'releasing' | 'released' | 'expired';
  expiresAt: number;
}

export interface VncTicket {
  ticket: string;
  taskId: string;
  deviceId: string;
  host: string;
  port: number;
  socketPath?: string;
  passwordFile?: string;
  width: number;
  height: number;
  display: number;
  expiresAt: number;
}

/** Device input never enters the durable command/action ledger. */
export class BrowserControl {
  private leases = new Map<string, Lease>();
  private taskLocks = new Map<string, Promise<void>>();
  private requests = new Map<string, number>();
  private vncTickets = new Map<string, VncTicket>();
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
    private resumeTask?: (taskId: string, prompt?: string) => void,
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
      for (const [token, ticket] of this.vncTickets) {
        if (ticket.expiresAt <= now) this.vncTickets.delete(token);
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

  private async finishEnd(lease: Lease, state: 'released' | 'expired', options?: { resume?: boolean; note?: string }) {
    let stopSucceeded = false;
    try {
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
      try {
        if (options?.resume) {
          const noteSuffix = options.note ? ` Owner note: ${options.note}` : '';
          const prompt = `The owner has returned browser control.${noteSuffix} Call browser.observe first to inspect the current screen, active tab, and URL, then continue the task from where it left off without repeating completed side effects.`;
          this.resumeTask?.(lease.taskId, prompt);
        } else {
          this.onReleased?.(lease.taskId);
        }
      } catch {
        // Post-release notification errors must not revert lease state back to 'releasing'
      }
    }
  }

  private end(lease: Lease, state: 'released' | 'expired', options?: { resume?: boolean; note?: string }) {
    if (!['pending', 'human'].includes(lease.state)) return;
    lease.state = 'releasing';
    this.publish(lease);
    this.background(this.finishEnd(lease, state, options));
  }

  status(taskId: string) {
    const lease = this.leases.get(taskId);
    if (lease) {
      this.expire(lease);
      return { ...lease };
    }
    return this.db.get('browser_control', taskId)?.data ?? null;
  }

  /** Used by the server-side RFB WebSocket proxy to enforce view-only vs interactive input. */
  canSendVncInput(taskId: string, deviceId: string): boolean {
    const lease = this.leases.get(taskId);
    if (!lease) return false;
    this.expire(lease);
    return lease.holder === deviceId && lease.state === 'human' && lease.expiresAt > Date.now();
  }

  /** Allow native RFB SetDesktopSize under Xvnc when no agent browser action is mid-flight. */
  canResizeVnc(taskId: string): boolean {
    const target = this.sessions.vncTarget(taskId);
    return Boolean(target && target.backend === 'xvnc' && !this.sessions.isBusy(taskId));
  }

  /** Consume a single-use, short-lived VNC WebSocket ticket issued by request({ type: 'vnc_ticket' }). */
  consumeVncTicket(ticket: string): VncTicket {
    requireThat(!this.closed && ticket.length >= 32, 'invalid_vnc_ticket');
    const found = this.vncTickets.get(ticket);
    this.vncTickets.delete(ticket);
    requireThat(found && found.expiresAt > Date.now(), 'invalid_vnc_ticket');
    requireThat(this.db.get('device', found.deviceId)?.data.revoked === false, 'revoked_device');
    const live = this.sessions.vncTarget(found.taskId);
    requireThat(
      live && (found.socketPath ? live.socketPath === found.socketPath : live.port === found.port),
      'browser_not_open',
    );
    return found;
  }

  revoke(deviceId: string) {
    for (const lease of this.leases.values()) {
      if (lease.holder === deviceId) this.end(lease, 'expired');
    }
    for (const [token, ticket] of this.vncTickets) {
      if (ticket.deviceId === deviceId) this.vncTickets.delete(token);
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
        await this.sessions.openForHuman(request.taskId, request.url ?? 'https://www.google.com', {
          ...(request.width ? { width: request.width } : {}),
          ...(request.height ? { height: request.height } : {}),
        });
        // Compute lease expiry AFTER Chrome spawn completes so slow launches don't burn the TTL.
        const readyNow = Date.now();
        if (previous && previous.holder === deviceId && previous.state === 'human') {
          previous.expiresAt = readyNow + this.leaseMs;
          this.publish(previous);
          return { ...previous, opened: true, serverNow: Date.now() };
        }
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
            lease.state = 'human';
            lease.expiresAt = Date.now() + this.leaseMs;
            this.publish(lease);
          }
        } catch {
          this.end(lease, 'expired');
        }
        return { ...lease, opened: true, serverNow: Date.now() };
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

    if (request.type === 'resize') {
      const previous = this.leases.get(request.taskId);
      if (previous) this.expire(previous);
      if (previous && ['pending', 'human'].includes(previous.state) && previous.holder !== deviceId) {
        requireThat(false, 'browser_control_held');
      }
      const result = await this.sessions.resize(request.taskId, request.width, request.height);
      return { ...result, serverNow: Date.now() };
    }

    if (request.type === 'reload') {
      const previous = this.leases.get(request.taskId);
      if (previous) this.expire(previous);
      if (previous && ['pending', 'human'].includes(previous.state) && previous.holder !== deviceId) {
        requireThat(false, 'browser_control_held');
      }
      const result = await this.sessions.reload(request.taskId, request.ignoreCache ?? false);
      let resumed = false;
      if (request.resume && !this.sessions.isHeld(request.taskId)) {
        this.resumeTask?.(
          request.taskId,
          'The remote Chrome tab has been reloaded cleanly. Call browser.observe first to inspect the current page and continue the task.',
        );
        resumed = true;
      }
      return { ...result, resumed, serverNow: Date.now() };
    }

    if (request.type === 'vnc_ticket') {
      const target = this.sessions.vncTarget(request.taskId);
      requireThat(target, 'browser_vnc_unavailable', 'Live VNC stream is not active for this session.');
      const token = randomBytes(32).toString('hex');
      const ticket: VncTicket = {
        ticket: token,
        taskId: request.taskId,
        deviceId,
        host: target.host,
        port: target.port,
        ...(target.socketPath ? { socketPath: target.socketPath } : {}),
        ...(target.passwordFile ? { passwordFile: target.passwordFile } : {}),
        width: target.width,
        height: target.height,
        display: target.display,
        expiresAt: Date.now() + 30_000,
      };
      this.vncTickets.set(token, ticket);
      return {
        ticket: token,
        taskId: ticket.taskId,
        width: ticket.width,
        height: ticket.height,
        backend: target.backend,
        resizable: target.resizable,
        expiresAt: ticket.expiresAt,
        serverNow: Date.now(),
      };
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
              lease.state = 'human';
              lease.expiresAt = Date.now() + this.leaseMs;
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

    const lease = this.leases.get(request.taskId);
    if (lease) this.expire(lease);
    requireThat(
      lease && lease.holder === deviceId && lease.leaseId === request.leaseId && ['pending', 'human'].includes(lease.state),
      'invalid_browser_lease',
    );
    if (request.type === 'release') {
      return this.withTaskLock(request.taskId, async () => {
        const current = this.leases.get(request.taskId);
        if (current) this.expire(current);
        requireThat(
          current && current.holder === deviceId && current.leaseId === request.leaseId && ['pending', 'human'].includes(current.state),
          'invalid_browser_lease',
        );
        const releaseOpts = {
          ...(request.resume !== undefined ? { resume: request.resume } : {}),
          ...(request.note !== undefined ? { note: request.note } : {}),
        };
        if (this.sessions.isBusy(request.taskId)) {
          this.end(current, 'released', releaseOpts);
        } else {
          current.state = 'releasing';
          this.publish(current);
          await this.finishEnd(current, 'released', releaseOpts);
        }
        return { ...current, resumed: Boolean(request.resume && current.state === 'released'), serverNow: Date.now() };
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
      return await this.sessions.humanInput(request.taskId, request.frameId, request.input);
    } catch {
      throw new Error('Browser input did not confirm completion. Inspect a fresh frame before acting again.');
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.vncTickets.clear();
    for (const lease of this.leases.values()) this.end(lease, 'expired');
    await Promise.all(this.transitions);
  }
}
