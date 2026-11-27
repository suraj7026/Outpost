import { existsSync, readdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  browserProfileRootFromEnvironment,
  cloneChromeProfile,
  launchTaskBrowser,
  type BrowserDriver,
  type BrowserElement,
  type BrowserEngine,
  type BrowserLaunchOptions,
  type BrowserObservationPayload,
  type BrowserTab,
} from './engine.js';
import { HumanInput, SAFE_BROWSER_KEYS } from './control-contracts.js';
import { assertSafeBrowserUrl, BrowserEgressProxy } from './ssrf-proxy.js';
import { Ledger } from '../core/ledger.js';
import { requireThat } from '../core/contracts.js';

const NormalizedCoord = z.number().min(0).max(1000);

export const BrowserAction = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('click'),
    ref: z.string().min(1).optional(),
    x: NormalizedCoord.optional(),
    y: NormalizedCoord.optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    double: z.boolean().optional(),
  }).refine(v => v.ref !== undefined || (v.x !== undefined && v.y !== undefined), 'Provide either ref or x and y'),
  z.strictObject({
    action: z.literal('hover'),
    ref: z.string().min(1).optional(),
    x: NormalizedCoord.optional(),
    y: NormalizedCoord.optional(),
  }).refine(v => v.ref !== undefined || (v.x !== undefined && v.y !== undefined), 'Provide either ref or x and y'),
  z.strictObject({
    action: z.literal('type'),
    text: z.string().max(20000),
    ref: z.string().min(1).optional(),
    x: NormalizedCoord.optional(),
    y: NormalizedCoord.optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('fill'),
    ref: z.string().min(1),
    text: z.string().max(20000),
    submit: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal('press'), key: z.enum(SAFE_BROWSER_KEYS) }),
  z.strictObject({
    action: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    amount: z.number().int().min(1).max(20).optional(),
    ref: z.string().min(1).optional(),
    x: z.number().min(-5000).max(5000).optional(),
    y: z.number().min(-5000).max(5000).optional(),
  }),
  z.strictObject({
    action: z.literal('drag'),
    fromX: NormalizedCoord,
    fromY: NormalizedCoord,
    toX: NormalizedCoord,
    toY: NormalizedCoord,
  }),
  z.strictObject({ action: z.literal('wait'), seconds: z.number().min(0.5).max(10).default(2) }),
  z.strictObject({ action: z.literal('navigate'), url: z.url().max(4096) }),
  z.strictObject({ action: z.literal('new_tab'), url: z.url().max(4096) }),
  z.strictObject({ action: z.literal('switch_tab'), tab: z.number().int().nonnegative() }),
  z.strictObject({ action: z.literal('close_tab') }),
  z.strictObject({ action: z.literal('back') }),
]);

export type BrowserActionInput = z.infer<typeof BrowserAction>;

type Mode = 'direct' | 'human';
type ProfileOwner = 'primary' | 'cloned' | 'ephemeral';

export interface EphemeralVisionFrame {
  observation: number;
  data: string;
  mimeType: string;
}

export interface BrowserObservationResult {
  observation: number;
  title: string;
  url: string;
  text: string;
  elements: Omit<BrowserElement, 'screenBox'>[];
  tabs: BrowserTab[];
  width: number;
  height: number;
  crashed?: boolean;
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  hasScreenshot: boolean;
}

export interface BrowserFrameResult {
  unchanged?: boolean;
  session: Record<string, unknown> | null;
  frame?: string | null;
  frameId?: string;
  width?: number;
  height?: number;
  tabs?: BrowserTab[];
  vncAvailable?: boolean;
  crashed?: boolean;
  backend?: 'xvnc' | 'xvfb';
  resizable?: boolean;
  capturedAt: string | null;
}

export interface BrowserSessionOptions {
  profileRoot?: string;
  chromeBinary?: string;
  maxSessions?: number;
  idleMs?: number;
  enableVnc?: boolean;
  enableEgressProxy?: boolean;
  sharePrimaryProfile?: boolean;
  vision?: boolean;
  createDriver?: (options: BrowserLaunchOptions) => Promise<BrowserDriver>;
}

interface Session {
  driver: BrowserDriver;
  profileOwner: ProfileOwner;
  profileDir: string;
  observation: number;
  observed: boolean;
  refs: Set<string>;
  url: string;
  width: number;
  height: number;
  crashed: boolean;
  pendingResize?: { width: number; height: number } | undefined;
  tabs: BrowserTab[];
  lastUsed: number;
  vision?: EphemeralVisionFrame | undefined;
  capture?: { observation: number; promise: Promise<{ bytes: Buffer; hash: string; url: string; tabs: BrowserTab[]; width: number; height: number; crashed: boolean }> };
  frames: Map<string, { observation: number; at: number; hash: string }>;
}

interface PendingCreate {
  promise: Promise<Session>;
  abort: AbortController;
  waiters: number;
}

function hasVncEndpoint(session: Session | undefined): boolean {
  if (!session) return false;
  return Boolean(session.driver.info.vncSocketPath) || session.driver.info.vncPort > 0;
}

function safeEphemeralProfileDir(profileRoot: string, taskId: string): string {
  requireThat(
    taskId.length > 0 &&
      taskId !== '.' &&
      taskId !== '..' &&
      basename(taskId) === taskId &&
      !taskId.includes('/') &&
      !taskId.includes('\\'),
    'invalid_task_id',
  );
  const ephemeralRoot = resolve(profileRoot, 'ephemeral');
  const target = resolve(ephemeralRoot, taskId);
  requireThat(target.startsWith(ephemeralRoot + sep), 'invalid_task_id');
  return target;
}

export class BrowserSessions {
  private sessions = new Map<string, Session>();
  private pendingCreates = new Map<string, PendingCreate>();
  private sessionLocks = new Map<string, Promise<void>>();
  private primaryOwner: string | null = null;
  private busy = new Map<string, AbortController>();
  private closing = new Map<string, Promise<void>>();
  private settling = new Set<Promise<void>>();
  private workByTask = new Map<string, Promise<void>>();
  private held = new Set<string>();
  private egressProxy: BrowserEgressProxy | null = null;
  private egressProxyPromise: Promise<BrowserEgressProxy> | null = null;
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private observationSequence = Date.now() * 1000;
  readonly engine: BrowserEngine = 'chrome-x11';

  constructor(private db: Ledger, private root: string, private options: BrowserSessionOptions = {}) {
    for (const row of db.list('browser')) {
      if (['idle', 'running', 'starting'].includes(String(row.data.state))) {
        db.put('browser', row.id, row.revision, { ...row.data, state: 'interrupted', visible: false, action: 'Server restarted; reopen the browser' });
      }
    }
    this.sweepEphemeralProfiles();
    const envIdle = Number(process.env.OUTPOST_BROWSER_IDLE_MS);
    const defaultIdleMs = Number.isFinite(envIdle) && envIdle >= 10_000 ? envIdle : 5 * 60_000;
    const idleMs = options.idleMs ?? defaultIdleMs;
    this.timer = setInterval(() => {
      for (const [taskId, session] of this.sessions) {
        if (!this.busy.has(taskId) && !this.held.has(taskId) && Date.now() - session.lastUsed > idleMs) {
          void this.stop(taskId, 'Idle session closed');
        }
      }
    }, Math.min(30_000, Math.max(10, idleMs)));
    this.timer.unref();
  }

  private profileRoot(): string {
    return this.options.profileRoot ?? browserProfileRootFromEnvironment(this.root);
  }

  private sweepEphemeralProfiles(): void {
    const ephemeralRoot = join(this.profileRoot(), 'ephemeral');
    if (!existsSync(ephemeralRoot)) return;
    try {
      for (const entry of readdirSync(ephemeralRoot)) {
        try {
          rmSync(join(ephemeralRoot, entry), { recursive: true, force: true });
        } catch {
          // Best-effort startup cleanup
        }
      }
    } catch {
      // Ignore unreadable ephemeral root
    }
  }

  private async cleanupProfileDir(profileOwner: ProfileOwner, profileDir: string): Promise<void> {
    if (profileOwner === 'primary') return;
    try {
      await rm(profileDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  private async ensureEgressProxy(): Promise<string | undefined> {
    const shouldRun = this.options.enableEgressProxy ?? !this.options.createDriver;
    if (!shouldRun) return undefined;
    if (this.egressProxy) return this.egressProxy.proxyUrl;
    if (!this.egressProxyPromise) {
      this.egressProxyPromise = BrowserEgressProxy.start().then(proxy => {
        if (this.closed) {
          void proxy.close();
          throw new Error('cancelled');
        }
        this.egressProxy = proxy;
        return proxy;
      }).catch(err => {
        this.egressProxyPromise = null;
        throw err;
      });
    }
    const proxy = await this.egressProxyPromise;
    return proxy.proxyUrl;
  }

  /** Per-task async mutex preventing concurrent mutations (resize, reload, cookies, open, actions) from racing. */
  private async withSessionLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.sessionLocks.set(taskId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(taskId) === tail) {
        this.sessionLocks.delete(taskId);
      }
    }
  }

  get visionEnabled(): boolean {
    if (this.options.vision !== undefined) return this.options.vision;
    return process.env.OUTPOST_BROWSER_VISION !== 'false';
  }

  private publish(taskId: string, state: string, mode: Mode, action: string, show = false) {
    const previous = this.db.get('browser', taskId), session = this.sessions.get(taskId);
    const previousNonce = previous?.data.showNonce;
    const showNonce = typeof previousNonce === 'number' ? previousNonce : 0;
    this.db.put('browser', taskId, previous?.revision ?? 0, {
      taskId,
      state,
      mode,
      action,
      visible: ['starting', 'running', 'idle'].includes(state) && (show || previous?.data.visible === true),
      showNonce: show ? showNonce + 1 : showNonce,
      url: session?.url ?? previous?.data.url ?? '',
      identity: session?.profileOwner === 'primary' ? 'owner-profile' : 'task-profile',
      engine: this.engine,
      vnc: hasVncEndpoint(session),
      width: session?.width ?? previous?.data.width ?? 1280,
      height: session?.height ?? previous?.data.height ?? 720,
      crashed: session?.crashed ?? false,
      backend: session?.driver.info.backend ?? previous?.data.backend ?? 'xvfb',
      resizable: session?.driver.info.resizable ?? true,
    });
  }

  private invalidate(session: Session) {
    session.observation = ++this.observationSequence;
    session.observed = false;
    session.refs.clear();
    session.frames.clear();
    session.vision = undefined;
  }

  private formatObservation(session: Session, payload: BrowserObservationPayload): BrowserObservationResult {
    const observation = ++this.observationSequence;
    session.observation = observation;
    session.observed = true;
    session.url = payload.url;
    session.width = payload.width || session.width;
    session.height = payload.height || session.height;
    session.crashed = Boolean(payload.crashed);
    session.tabs = payload.tabs ?? [];
    session.refs = new Set(payload.elements.map(el => el.ref));
    session.frames.clear();

    if (payload.imageBase64 && this.visionEnabled) {
      session.vision = {
        observation,
        data: payload.imageBase64,
        mimeType: payload.mimeType || 'image/jpeg',
      };
    } else {
      session.vision = undefined;
    }

    return {
      observation,
      title: payload.title,
      url: payload.url,
      text: payload.text,
      elements: payload.elements.map(({ screenBox: _box, ...rest }) => rest),
      tabs: session.tabs,
      width: session.width,
      height: session.height,
      ...(session.crashed ? { crashed: true } : {}),
      ...(payload.scroll ? { scroll: payload.scroll } : {}),
      hasScreenshot: !!session.vision,
    };
  }

  private async get(
    taskId: string,
    signal: AbortSignal,
    startUrl?: string,
    dimensions?: { width?: number; height?: number },
    options?: { useOwnerProfile?: boolean },
  ): Promise<Session> {
    requireThat(!signal.aborted && !this.closed, 'cancelled');
    const saved = this.sessions.get(taskId);
    if (saved && saved.driver.isAlive()) return saved;
    if (saved) {
      this.sessions.delete(taskId);
      if (this.primaryOwner === taskId) this.primaryOwner = null;
      void this.cleanupProfileDir(saved.profileOwner, saved.profileDir);
    }

    // Coalesce concurrent launches for the same taskId instead of double-spawning.
    const inflight = this.pendingCreates.get(taskId);
    if (inflight) {
      inflight.waiters++;
      const onCallerAbort = () => {
        inflight.waiters = Math.max(0, inflight.waiters - 1);
        if (inflight.waiters === 0) inflight.abort.abort();
      };
      signal.addEventListener('abort', onCallerAbort, { once: true });
      try {
        const session = await inflight.promise;
        requireThat(!signal.aborted && !this.closed, 'cancelled');
        return session;
      } finally {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }

    // Reserve capacity slot atomically BEFORE any async await (counts live + in-flight creates).
    const activeSlots = new Set([...this.sessions.keys(), ...this.pendingCreates.keys()]);
    requireThat(activeSlots.size < (this.options.maxSessions ?? 4), 'browser_capacity');

    const useOwnerProfile = options?.useOwnerProfile ?? this.options.sharePrimaryProfile ?? false;
    const profileRoot = this.profileRoot();
    const primaryDir = join(profileRoot, 'primary');
    const ephemeralRoot = join(profileRoot, 'ephemeral');

    let profileDir: string;
    let profileOwner: ProfileOwner;
    if (useOwnerProfile) {
      const canOwnPrimary = this.primaryOwner === null || this.primaryOwner === taskId;
      if (canOwnPrimary) {
        this.primaryOwner = taskId;
        profileOwner = 'primary';
        profileDir = primaryDir;
      } else {
        profileOwner = 'cloned';
        profileDir = safeEphemeralProfileDir(profileRoot, taskId);
      }
    } else {
      profileOwner = 'ephemeral';
      profileDir = safeEphemeralProfileDir(profileRoot, taskId);
    }

    const createAbort = new AbortController();
    const createPromise = (async (): Promise<Session> => {
      try {
        if (profileOwner === 'primary') {
          await mkdir(primaryDir, { recursive: true, mode: 0o700 });
          await chmod(primaryDir, 0o700);
        } else if (profileOwner === 'cloned') {
          await mkdir(ephemeralRoot, { recursive: true, mode: 0o700 });
          await chmod(ephemeralRoot, 0o700);
          cloneChromeProfile(primaryDir, profileDir);
          await chmod(profileDir, 0o700);
        } else {
          await mkdir(ephemeralRoot, { recursive: true, mode: 0o700 });
          await chmod(ephemeralRoot, 0o700);
          await mkdir(profileDir, { recursive: true, mode: 0o700 });
          await chmod(profileDir, 0o700);
        }

        const downloadsDir = join(this.root, 'workspaces', taskId, 'browser-downloads');
        await mkdir(downloadsDir, { recursive: true, mode: 0o700 });

        const proxyServer = await this.ensureEgressProxy();
        const create = this.options.createDriver ?? launchTaskBrowser;
        const width = dimensions?.width ?? 1280;
        const height = dimensions?.height ?? 720;
        const driver = await create({
          profileDir,
          downloadsDir,
          ...(startUrl === undefined ? {} : { startUrl }),
          width,
          height,
          enableVnc: this.options.enableVnc ?? true,
          ...(this.options.chromeBinary ? { chromeBinary: this.options.chromeBinary } : {}),
          ...(proxyServer ? { proxyServer } : {}),
          signal: createAbort.signal,
        });

        try {
          createAbort.signal.throwIfAborted();
          requireThat(!this.closed, 'cancelled');
          const session: Session = {
            driver,
            profileOwner,
            profileDir,
            observation: ++this.observationSequence,
            observed: false,
            refs: new Set(),
            url: startUrl ?? 'about:blank',
            width: driver.info.width || width,
            height: driver.info.height || height,
            crashed: false,
            tabs: [{ tab: 0, url: startUrl ?? 'about:blank', active: true }],
            lastUsed: Date.now(),
            frames: new Map(),
          };
          this.sessions.set(taskId, session);
          driver.onClose(() => {
            if (this.sessions.get(taskId) !== session) return;
            this.sessions.delete(taskId);
            if (this.primaryOwner === taskId) this.primaryOwner = null;
            this.busy.get(taskId)?.abort();
            void this.cleanupProfileDir(session.profileOwner, session.profileDir);
            this.publish(taskId, 'interrupted', 'direct', 'Browser disconnected; reopen before continuing');
          });
          createAbort.signal.throwIfAborted();
          return session;
        } catch (error) {
          if (this.primaryOwner === taskId) this.primaryOwner = null;
          this.sessions.delete(taskId);
          await driver.close();
          await this.cleanupProfileDir(profileOwner, profileDir);
          throw error;
        }
      } catch (error) {
        if (this.primaryOwner === taskId && !this.sessions.has(taskId)) this.primaryOwner = null;
        if (!this.sessions.has(taskId)) {
          await this.cleanupProfileDir(profileOwner, profileDir);
        }
        throw error;
      } finally {
        this.pendingCreates.delete(taskId);
      }
    })();

    const entry: PendingCreate = { promise: createPromise, abort: createAbort, waiters: 1 };
    this.pendingCreates.set(taskId, entry);

    const onCallerAbort = () => {
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.abort.abort();
    };
    signal.addEventListener('abort', onCallerAbort, { once: true });
    try {
      const session = await createPromise;
      requireThat(!signal.aborted && !this.closed, 'cancelled');
      return session;
    } finally {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }

  async execute<T>(
    taskId: string,
    mode: Mode,
    action: string,
    signal: AbortSignal,
    work: (session: Session, signal: AbortSignal) => Promise<T>,
    startUrl?: string,
    launchOptions?: { useOwnerProfile?: boolean; show?: boolean; requireOpen?: boolean },
  ): Promise<T> {
    requireThat(!this.closed && !signal.aborted, 'cancelled');
    requireThat(mode === 'human' ? this.held.has(taskId) : !this.held.has(taskId), 'browser_control_held');
    requireThat(
      !this.busy.has(taskId) && !this.closing.has(taskId),
      'parallel_browser_action_blocked',
      'Only one browser action may run at a time. Wait for the previous browser action to finish, inspect the updated screen and elements, and react before issuing the next action.',
    );
    const existing = launchOptions?.requireOpen ? this.sessions.get(taskId) : undefined;
    if (launchOptions?.requireOpen) requireThat(existing?.driver.isAlive(), 'browser_not_open');

    let settle!: () => void;
    const completed = new Promise<void>(resolve => { settle = resolve; });
    this.settling.add(completed);
    this.workByTask.set(taskId, completed);
    const controller = new AbortController();
    const abort = () => { controller.abort(); void this.stop(taskId, 'Browser work interrupted'); };
    this.busy.set(taskId, controller);
    signal.addEventListener('abort', abort, { once: true });
    this.publish(taskId, 'starting', mode, action, launchOptions?.show === true);
    try {
      return await this.withSessionLock(taskId, async () => {
        requireThat(mode === 'human' ? this.held.has(taskId) : !this.held.has(taskId), 'browser_control_held');
        controller.signal.throwIfAborted();
        const session = existing ?? await this.get(taskId, controller.signal, startUrl, undefined, launchOptions);
        controller.signal.throwIfAborted();
        requireThat(session.driver.isAlive(), 'browser_not_open');
        this.publish(taskId, 'running', mode, action);
        const result = await work(session, controller.signal);
        controller.signal.throwIfAborted();
        session.lastUsed = Date.now();
        this.publish(taskId, 'idle', mode, 'Ready');
        return result;
      });
    } catch (error) {
      this.publish(
        taskId,
        controller.signal.aborted ? 'interrupted' : this.sessions.has(taskId) ? 'idle' : 'closed',
        mode,
        mode === 'human'
          ? 'Input outcome uncertain; inspect the page before acting again'
          : error instanceof Error ? error.message.slice(0, 300) : 'Browser action failed',
      );
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      this.busy.delete(taskId);
      this.settling.delete(completed);
      this.workByTask.delete(taskId);
      settle();
      const pending = this.sessions.get(taskId)?.pendingResize;
      if (pending && !this.closed && !this.closing.has(taskId)) {
        void this.resize(taskId, pending.width, pending.height).catch(() => {});
      }
    }
  }

  private webUrl(url: string) {
    assertSafeBrowserUrl(url);
  }

  async observe(session: Session): Promise<BrowserObservationResult> {
    this.invalidate(session);
    const payload = await session.driver.observe({ includeImage: this.visionEnabled, annotate: this.visionEnabled });
    return this.formatObservation(session, payload);
  }

  async open(
    taskId: string,
    url: string,
    signal: AbortSignal,
    options?: { useOwnerProfile?: boolean; show?: boolean },
  ): Promise<BrowserObservationResult> {
    this.webUrl(url);
    const alreadyOpen = this.isOpen(taskId);
    return this.execute(
      taskId,
      'direct',
      'Open page',
      signal,
      async session => {
        if (alreadyOpen || session.url !== url) {
          this.invalidate(session);
          const payload = await session.driver.act({
            action: 'navigate',
            url,
            includeImage: this.visionEnabled,
            annotate: this.visionEnabled,
          });
          return this.formatObservation(session, payload);
        }
        return this.observe(session);
      },
      url,
      options,
    );
  }

  private async resizeUnlocked(
    taskId: string,
    session: Session,
    width: number,
    height: number,
  ): Promise<{ width: number; height: number; queued: boolean }> {
    const clampedW = Math.max(480, Math.min(1920, Math.floor(width / 2) * 2));
    const clampedH = Math.max(400, Math.min(1200, Math.floor(height / 2) * 2));
    session.pendingResize = undefined;
    if (session.width === clampedW && session.height === clampedH) {
      return { width: session.width, height: session.height, queued: false };
    }
    if (session.driver.resize) {
      const result = await session.driver.resize(clampedW, clampedH);
      session.width = result.width || clampedW;
      session.height = result.height || clampedH;
    } else {
      session.width = clampedW;
      session.height = clampedH;
    }
    this.invalidate(session);
    session.lastUsed = Date.now();
    const record = this.db.get('browser', taskId);
    const mode = (record?.data.mode === 'human' ? 'human' : 'direct') as Mode;
    this.publish(taskId, String(record?.data.state ?? 'idle'), mode, String(record?.data.action ?? 'Ready'));
    return { width: session.width, height: session.height, queued: false };
  }

  /** Launch or focus a browser session directly on owner request (explicit owner profile opt-in). */
  async openForHuman(
    taskId: string,
    url = 'https://www.google.com',
    dimensions?: { width?: number; height?: number },
  ): Promise<{ url: string; vncPort: number; vncSocketPath?: string; width: number; height: number; backend?: 'xvnc' | 'xvfb'; resizable?: boolean }> {
    this.webUrl(url);
    return this.withSessionLock(taskId, async () => {
      const controller = new AbortController();
      const alreadyOpen = this.sessions.has(taskId) && Boolean(this.sessions.get(taskId)?.driver.isAlive());
      const session = await this.get(taskId, controller.signal, url, dimensions, { useOwnerProfile: true });
      if (alreadyOpen && dimensions?.width && dimensions?.height && (session.width !== dimensions.width || session.height !== dimensions.height)) {
        await this.resizeUnlocked(taskId, session, dimensions.width, dimensions.height).catch(() => {});
      }
      if (alreadyOpen && url && session.url !== url) {
        const payload = await session.driver.act({ action: 'navigate', url, includeImage: false, annotate: false });
        session.url = payload.url;
        session.tabs = payload.tabs ?? session.tabs;
        session.crashed = Boolean(payload.crashed);
      }
      this.invalidate(session);
      session.lastUsed = Date.now();
      this.publish(taskId, 'idle', 'human', 'Owner opened remote browser', true);
      return {
        url: session.url,
        vncPort: session.driver.info.vncPort,
        ...(session.driver.info.vncSocketPath ? { vncSocketPath: session.driver.info.vncSocketPath } : {}),
        width: session.width,
        height: session.height,
        backend: session.driver.info.backend ?? 'xvfb',
        resizable: session.driver.info.resizable ?? true,
      };
    });
  }

  /** Dynamically resize the browser viewport to match the client Split / Full-window pane. */
  async resize(taskId: string, width: number, height: number): Promise<{ width: number; height: number; queued: boolean }> {
    const initial = this.sessions.get(taskId);
    requireThat(initial && initial.driver.isAlive(), 'browser_not_open');
    const clampedW = Math.max(480, Math.min(1920, Math.floor(width / 2) * 2));
    const clampedH = Math.max(400, Math.min(1200, Math.floor(height / 2) * 2));
    if (this.busy.has(taskId)) {
      initial.pendingResize = { width: clampedW, height: clampedH };
      return { width: initial.width, height: initial.height, queued: true };
    }
    return this.withSessionLock(taskId, async () => {
      const session = this.sessions.get(taskId);
      requireThat(session && session.driver.isAlive(), 'browser_not_open');
      if (this.busy.has(taskId)) {
        session.pendingResize = { width: clampedW, height: clampedH };
        return { width: session.width, height: session.height, queued: true };
      }
      return this.resizeUnlocked(taskId, session, clampedW, clampedH);
    });
  }

  /** Reload the active tab cleanly, recovering from renderer crashes (Aw, Snap!). */
  async reload(taskId: string, ignoreCache = false): Promise<{ reloaded: boolean; url: string; title: string; crashed: boolean }> {
    const initial = this.sessions.get(taskId);
    requireThat(initial && initial.driver.isAlive(), 'browser_not_open');
    requireThat(!this.busy.has(taskId), 'parallel_browser_action_blocked');
    return this.withSessionLock(taskId, async () => {
      const session = this.sessions.get(taskId);
      requireThat(session && session.driver.isAlive(), 'browser_not_open');
      requireThat(!this.busy.has(taskId), 'parallel_browser_action_blocked');
      let url = session.url;
      let title = '';
      let crashed = false;
      if (session.driver.reload) {
        const res = await session.driver.reload({ ignoreCache });
        url = res.url || session.url;
        title = res.title || '';
        crashed = Boolean(res.crashed);
        session.url = url;
        session.tabs = res.tabs ?? session.tabs;
        session.width = res.width || session.width;
        session.height = res.height || session.height;
        session.crashed = crashed;
      } else if (session.url) {
        const payload = await session.driver.act({ action: 'navigate', url: session.url, includeImage: false, annotate: false });
        url = payload.url || session.url;
        title = payload.title || '';
        crashed = Boolean(payload.crashed);
        session.url = url;
        session.tabs = payload.tabs ?? session.tabs;
        session.crashed = crashed;
      }
      this.invalidate(session);
      session.lastUsed = Date.now();
      const mode = (this.held.has(taskId) ? 'human' : 'direct') as Mode;
      this.publish(taskId, 'idle', mode, crashed ? 'Tab crashed' : 'Tab reloaded');
      return { reloaded: true, url, title, crashed };
    });
  }

  async act(session: Session, observation: number, input: BrowserActionInput): Promise<BrowserObservationResult> {
    requireThat(
      session.observed && session.observation === observation,
      'stale_observation',
      'The page updated after your previous action. Observe the current screen and elements before acting again.',
    );
    if ('ref' in input && input.ref !== undefined) {
      requireThat(session.refs.has(input.ref), 'unknown_browser_ref', 'Element ref is not in the current observation.');
    }
    if (input.action === 'navigate' || input.action === 'new_tab') {
      this.webUrl(input.url);
    }
    // Immediately invalidate so any parallel call in the same LLM turn fails closed.
    this.invalidate(session);
    const payload = await session.driver.act({
      ...input,
      includeImage: this.visionEnabled,
      annotate: this.visionEnabled,
    });
    return this.formatObservation(session, payload);
  }

  /** Pop the latest ephemeral screenshot for a tool return without writing base64 into SQLite. */
  consumeVision(taskId: string, observation?: number): EphemeralVisionFrame | null {
    const session = this.sessions.get(taskId);
    if (!session?.vision) return null;
    if (observation !== undefined && session.vision.observation !== observation) return null;
    const frame = session.vision;
    session.vision = undefined;
    return frame;
  }

  async capture(session: Session): Promise<Buffer> {
    const shot = await session.driver.screenshot({ format: 'png', annotate: false });
    return Buffer.from(shot.imageBase64, 'base64');
  }

  async frame(taskId: string, lastFrameId?: string, options: { includeImage?: boolean } = {}): Promise<BrowserFrameResult> {
    const record = this.db.get('browser', taskId), session = this.sessions.get(taskId);
    if (!session || !session.driver.isAlive()) {
      return { session: record?.data ?? null, frame: null, vncAvailable: false, capturedAt: null };
    }
    const buildMetadata = (at: number) => ({
      session: {
        ...this.db.get('browser', taskId)?.data,
        url: session.url,
        width: session.width,
        height: session.height,
        crashed: session.crashed,
      },
      width: session.width,
      height: session.height,
      tabs: session.tabs,
      vncAvailable: hasVncEndpoint(session),
      crashed: session.crashed,
      backend: session.driver.info.backend ?? 'xvfb',
      resizable: session.driver.info.resizable ?? true,
      capturedAt: new Date(at).toISOString(),
    });

    // Fast lightweight status path when live noVNC is streaming (zero X11 screenshot / PIL overhead).
    if (options.includeImage === false) {
      if (!this.busy.has(taskId) && session.driver.status) {
        try {
          const live = await session.driver.status();
          const changed = live.url !== session.url || live.width !== session.width || live.height !== session.height || Boolean(live.crashed) !== session.crashed;
          session.url = live.url || session.url;
          session.tabs = live.tabs ?? session.tabs;
          if (live.width) session.width = live.width;
          if (live.height) session.height = live.height;
          session.crashed = Boolean(live.crashed);
          if (changed) {
            const currentRec = this.db.get('browser', taskId);
            const mode = (currentRec?.data.mode === 'human' ? 'human' : 'direct') as Mode;
            this.publish(taskId, String(currentRec?.data.state ?? 'idle'), mode, session.crashed ? 'Tab crashed' : String(currentRec?.data.action ?? 'Ready'));
          }
        } catch {
          // Keep cached metadata if status RPC races with shutdown or transient busy state.
        }
      }
      return { unchanged: true, ...buildMetadata(Date.now()), ...(lastFrameId ? { frameId: lastFrameId } : {}) };
    }

    // Never queue snapshot polling behind an active multi-second agent action.
    if (this.busy.has(taskId) && lastFrameId) {
      return { unchanged: true, ...buildMetadata(Date.now()), frameId: lastFrameId };
    }

    const observation = session.observation;
    if (!session.capture || session.capture.observation !== observation) {
      const capture = {
        observation,
        promise: session.driver.screenshot({ format: 'jpeg', quality: 65, annotate: false }).then(shot => {
          const bytes = Buffer.from(shot.imageBase64, 'base64');
          return {
            bytes,
            hash: createHash('sha256').update(bytes).digest('hex'),
            url: shot.url || session.url,
            tabs: shot.tabs ?? session.tabs,
            width: shot.width || session.width,
            height: shot.height || session.height,
            crashed: Boolean(shot.crashed),
          };
        }),
      };
      session.capture = capture;
      void capture.promise.finally(() => { if (session.capture === capture) delete session.capture; }).catch(() => {});
    }
    const { bytes, hash, url, tabs, width, height, crashed } = await session.capture.promise;
    const at = Date.now();
    if (this.sessions.get(taskId) !== session || observation !== session.observation) {
      return { unchanged: true, ...buildMetadata(at), ...(lastFrameId ? { frameId: lastFrameId } : {}) };
    }
    session.url = url;
    session.tabs = tabs;
    session.width = width;
    session.height = height;
    session.crashed = crashed;
    const metadata = buildMetadata(at);
    if (lastFrameId) {
      const previous = session.frames.get(lastFrameId);
      if (previous && previous.observation === observation && previous.hash === hash) {
        session.frames.delete(lastFrameId);
        session.frames.set(lastFrameId, { observation, at, hash });
        return { unchanged: true, ...metadata, frameId: lastFrameId };
      }
    }
    const frameId = randomUUID();
    session.frames.set(frameId, { observation, at, hash });
    while (session.frames.size > 20) session.frames.delete(session.frames.keys().next().value!);
    return { ...metadata, frame: bytes.toString('base64'), frameId };
  }

  vncTarget(taskId: string): {
    host: string;
    port: number;
    socketPath?: string;
    passwordFile?: string;
    width: number;
    height: number;
    display: number;
    backend: 'xvnc' | 'xvfb';
    resizable: boolean;
  } | null {
    const session = this.sessions.get(taskId);
    if (!session || !session.driver.isAlive() || !hasVncEndpoint(session)) return null;
    return {
      host: '127.0.0.1',
      port: session.driver.info.vncPort,
      ...(session.driver.info.vncSocketPath ? { socketPath: session.driver.info.vncSocketPath } : {}),
      ...(session.driver.info.vncPasswordFile ? { passwordFile: session.driver.info.vncPasswordFile } : {}),
      width: session.width,
      height: session.height,
      display: session.driver.info.display,
      backend: session.driver.info.backend ?? 'xvfb',
      resizable: session.driver.info.resizable ?? true,
    };
  }

  isBusy(taskId: string) { return this.busy.has(taskId); }

  async exportCookies(taskId: string): Promise<Record<string, unknown>[]> {
    return this.withSessionLock(taskId, async () => {
      const session = this.sessions.get(taskId);
      requireThat(session && session.driver.isAlive(), 'browser_not_open');
      return session.driver.exportCookies();
    });
  }

  async importCookies(taskId: string, cookies: Record<string, unknown>[]): Promise<void> {
    return this.withSessionLock(taskId, async () => {
      const session = this.sessions.get(taskId);
      requireThat(session && session.driver.isAlive(), 'browser_not_open');
      await session.driver.importCookies(cookies);
      this.invalidate(session);
    });
  }

  reserve(taskId: string) {
    requireThat(!this.closed && this.sessions.has(taskId) && !this.closing.has(taskId), 'browser_not_open');
    requireThat(!this.held.has(taskId), 'browser_control_held');
    this.held.add(taskId);
  }

  isHeld(taskId: string) { return this.held.has(taskId); }
  isOpen(taskId: string) { return this.sessions.has(taskId) && !!this.sessions.get(taskId)?.driver.isAlive(); }
  isVisible(taskId: string) { return this.isOpen(taskId) && this.db.get('browser', taskId)?.data.visible === true; }
  listOpen() {
    const open: {
      taskId: string;
      url: string;
      lastUsed: number;
      busy: boolean;
      held: boolean;
      profileOwner: ProfileOwner;
    }[] = [];
    for (const [taskId, session] of this.sessions) {
      if (!session.driver.isAlive()) continue;
      open.push({
        taskId,
        url: session.url,
        lastUsed: session.lastUsed,
        busy: this.busy.has(taskId),
        held: this.held.has(taskId),
        profileOwner: session.profileOwner,
      });
    }
    return open;
  }
  /** Close open idle browser sessions across tasks to free memory without disrupting active work. */
  async closeIdle(options: {
    exceptTaskId?: string;
    canCloseHeld?: (taskId: string) => boolean;
    reason?: string;
  } = {}): Promise<{ closedTaskIds: string[]; skippedCount: number; remainingCount: number }> {
    const candidates = [...this.sessions.keys()];
    const toClose: string[] = [];
    let skippedCount = 0;
    for (const taskId of candidates) {
      if (options.exceptTaskId && taskId === options.exceptTaskId) continue;
      if (this.busy.has(taskId)) {
        skippedCount += 1;
        continue;
      }
      if (this.held.has(taskId) && !options.canCloseHeld?.(taskId)) {
        skippedCount += 1;
        continue;
      }
      toClose.push(taskId);
    }
    const reason = options.reason ?? 'Cleared idle browser session';
    await Promise.all(toClose.map(taskId => this.stop(taskId, reason)));
    return {
      closedTaskIds: toClose,
      skippedCount,
      remainingCount: this.listOpen().length,
    };
  }
  settled(taskId: string) { return this.workByTask.get(taskId) ?? Promise.resolve(); }
  refreshObservation(taskId: string) {
    const session = this.sessions.get(taskId);
    if (session) { this.invalidate(session); session.lastUsed = Date.now(); }
  }
  release(taskId: string) {
    this.held.delete(taskId);
    this.refreshObservation(taskId);
  }

  async humanInput(taskId: string, frameId: string, input: z.infer<typeof HumanInput>) {
    return this.execute(taskId, 'human', 'Owner browser input', new AbortController().signal, async session => {
      const frame = session.frames.get(frameId);
      requireThat(
        frame && frame.observation === session.observation && Date.now() - frame.at < 5000,
        'stale_browser_frame',
        'Refresh the browser view before acting.',
      );
      this.invalidate(session);
      switch (input.action) {
        case 'click': {
          requireThat(input.x < session.width && input.y < session.height, 'invalid_browser_coordinates');
          await session.driver.act({
            action: 'click',
            x: (input.x / session.width) * 1000,
            y: (input.y / session.height) * 1000,
            includeImage: false,
            annotate: false,
          });
          break;
        }
        case 'text':
          await session.driver.act({ action: 'type', text: input.text, clear: false, includeImage: false, annotate: false });
          break;
        case 'key':
          await session.driver.act({ action: 'press', key: input.key, includeImage: false, annotate: false });
          break;
        case 'scroll':
          await session.driver.act({
            action: 'scroll',
            direction: input.y < 0 ? 'up' : 'down',
            amount: Math.max(1, Math.min(12, Math.round(Math.abs(input.y) / 100) || 4)),
            includeImage: false,
            annotate: false,
          });
          break;
        case 'navigate':
          this.webUrl(input.url);
          await session.driver.act({ action: 'navigate', url: input.url, includeImage: false, annotate: false });
          break;
        case 'switch_tab':
          await session.driver.act({ action: 'switch_tab', tab: input.tab, includeImage: false, annotate: false });
          break;
      }
      return { applied: true };
    });
  }

  async stop(taskId: string, reason = 'Session closed') {
    this.release(taskId);
    const closing = this.closing.get(taskId);
    if (closing) return closing;
    this.busy.get(taskId)?.abort();
    const pending = this.pendingCreates.get(taskId);
    if (pending) pending.abort.abort();
    const session = this.sessions.get(taskId);
    this.sessions.delete(taskId);
    if (this.primaryOwner === taskId) this.primaryOwner = null;
    if (this.db.get('browser', taskId)) this.publish(taskId, 'closed', 'direct', reason);
    if (session) {
      const closed = session.driver
        .close()
        .catch(() => {})
        .then(() => this.cleanupProfileDir(session.profileOwner, session.profileDir))
        .finally(() => { this.closing.delete(taskId); });
      this.closing.set(taskId, closed);
      await closed;
    } else if (pending) {
      await pending.promise.catch(() => {});
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const controller of this.busy.values()) controller.abort();
    for (const pending of this.pendingCreates.values()) pending.abort.abort();
    await Promise.all([...this.sessions.keys()].map(taskId => this.stop(taskId, 'Server stopped')));
    await Promise.all([...this.closing.values(), ...this.settling, ...[...this.pendingCreates.values()].map(p => p.promise.catch(() => {}))]);
    if (this.egressProxy) {
      const proxy = this.egressProxy;
      this.egressProxy = null;
      await proxy.close();
    } else if (this.egressProxyPromise) {
      const p = this.egressProxyPromise;
      this.egressProxyPromise = null;
      await p.then(proxy => proxy.close()).catch(() => {});
    }
  }
}
