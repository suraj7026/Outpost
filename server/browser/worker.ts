import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Fault } from '../core/contracts.js';
import { browserEnvironment, type BrowserDriver, type BrowserLaunchOptions, type BrowserPageFrame, type BrowserStartInfo } from './engine.js';
import type { BrowserWorkerCommand, BrowserWorkerOpenResult, BrowserWorkerRequest, BrowserWorkerResponse } from './worker-contracts.js';

type Peer = {
  child: ChildProcess;
  outstanding: Map<string, { complete: (message: BrowserWorkerResponse) => void; fail: (error: Error) => void }>;
  drivers: Map<string, () => void>;
  subscriptions: Map<string, (frame: BrowserPageFrame) => void>;
};

function interrupted() {
  return new Fault('browser_interrupted', 'The browser worker disconnected. Open the browser again.');
}

export class BrowserWorker {
  private peer: Peer | undefined;
  private closed = false;
  private retryAt = 0;

  private start(): Peer {
    if (this.closed || Date.now() < this.retryAt) throw interrupted();
    if (this.peer?.child.connected) return this.peer;
    const source = import.meta.url.endsWith('.ts');
    const entry = fileURLToPath(new URL(source ? './worker-entry.ts' : './worker-entry.js', import.meta.url));
    const child = fork(entry, [], {
      execArgv: source ? ['--import', 'tsx'] : [],
      env: {
        ...browserEnvironment(),
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const peer: Peer = { child, outstanding: new Map(), drivers: new Map(), subscriptions: new Map() };
    this.peer = peer;
    child.on('message', (message: BrowserWorkerResponse) => {
      if (message.type === 'result' || message.type === 'error') peer.outstanding.get(message.request)?.complete(message);
      else if (message.type === 'frame') peer.subscriptions.get(message.subscription)?.(message.frame);
      else if (message.type === 'closed') peer.drivers.get(message.session)?.();
    });
    child.once('exit', () => this.disconnected(peer));
    child.once('error', () => this.disconnected(peer));
    child.once('disconnect', () => this.disconnected(peer));
    return peer;
  }

  private disconnected(peer: Peer) {
    if (this.peer === peer) {
      this.peer = undefined;
      this.retryAt = Date.now() + 750;
    }
    for (const outstanding of peer.outstanding.values()) outstanding.fail(interrupted());
    for (const close of peer.drivers.values()) close();
    peer.subscriptions.clear();
  }

  private call<T>(peer: Peer, session: string, command: BrowserWorkerCommand): Promise<T> {
    if (!peer.child.connected || this.closed) return Promise.reject(interrupted());
    const request = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const settle = (callback: () => void) => {
        if (!peer.outstanding.delete(request)) return;
        clearTimeout(deadline);
        callback();
      };
      const fail = (error: Error) => settle(() => reject(error));
      const deadline = setTimeout(() => {
        fail(new Fault('browser_worker_timeout', 'Browser response timed out. Reopen it before acting again.'));
        peer.child.kill('SIGTERM');
      }, command.type === 'open' ? 25_000 : 27_000);
      deadline.unref();
      peer.outstanding.set(request, {
        fail,
        complete: message => settle(() => {
          if (message.type === 'result') resolve(message.value as T);
          else if (message.type === 'error') reject(new Fault(message.code, message.message));
        }),
      });
      const envelope: BrowserWorkerRequest = { request, session, command };
      peer.child.send(envelope, error => { if (error) fail(interrupted()); });
    });
  }

  async create(options: BrowserLaunchOptions): Promise<BrowserDriver> {
    options.signal?.throwIfAborted();
    const peer = this.start();
    const session = randomUUID();
    const invoke = <T>(command: BrowserWorkerCommand) => this.call<T>(peer, session, command);
    const { signal, ...wireOptions } = options;
    const info = await invoke<BrowserWorkerOpenResult>({ type: 'open', options: wireOptions });
    if (signal?.aborted || !peer.child.connected) {
      await invoke({ type: 'close' }).catch(() => {});
      signal?.throwIfAborted();
      throw interrupted();
    }
    let alive = true;
    let closing: Promise<void> | undefined;
    const listeners = new Set<() => void>();
    const subscriptions = new Set<string>();
    const markClosed = () => {
      if (!alive) return;
      alive = false;
      peer.drivers.delete(session);
      for (const subscription of subscriptions) peer.subscriptions.delete(subscription);
      subscriptions.clear();
      for (const listener of listeners) listener();
      listeners.clear();
    };
    peer.drivers.set(session, markClosed);
    return {
      info,
      isAlive: () => alive && peer.child.connected,
      onClose: listener => { if (alive) listeners.add(listener); else listener(); },
      observe: options => invoke({ type: 'observe', ...(options ? { options } : {}) }),
      act: args => invoke({ type: 'act', args }),
      interact: args => invoke({ type: 'interact', args }),
      setOwnerControl: enabled => invoke({ type: 'ownerControl', enabled }),
      screenshot: options => invoke({ type: 'screenshot', ...(options ? { options } : {}) }),
      status: () => invoke({ type: 'status' }),
      resize: async (width, height) => {
        const size = await invoke<BrowserStartInfo>({ type: 'resize', width, height });
        Object.assign(info, size);
        return size;
      },
      reload: options => invoke({ type: 'reload', ...(options ? { options } : {}) }),
      exportCookies: () => invoke({ type: 'exportCookies' }),
      importCookies: cookies => invoke({ type: 'importCookies', cookies }),
      watch: async (tabId, listener) => {
        const subscription = randomUUID();
        subscriptions.add(subscription);
        peer.subscriptions.set(subscription, listener);
        const detach = () => {
          subscriptions.delete(subscription);
          peer.subscriptions.delete(subscription);
        };
        try {
          await invoke({ type: 'watch', subscription, tabId });
        } catch (error) {
          detach();
          throw error;
        }
        return () => {
          detach();
          if (alive) void invoke({ type: 'unwatch', subscription }).catch(() => {});
        };
      },
      close: () => closing ??= invoke<void>({ type: 'close' }).catch(() => {}).finally(markClosed),
    };
  }

  async close() {
    this.closed = true;
    const child = this.peer?.child;
    if (!child) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      timer.unref();
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
}
