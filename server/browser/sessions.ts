import { existsSync, readdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BROWSER_VIEWPORT_PRESETS,
  browserProfileRootFromEnvironment,
  clampBrowserViewport,
  type BrowserDriver,
  type BrowserElement,
  type BrowserEngine,
  type BrowserLaunchOptions,
  type BrowserObservationPayload,
  type BrowserPageFrame,
  type BrowserStatusPayload,
  type BrowserTab,
  type BrowserViewportPreset,
} from './engine.js';
import { BrowserWorker } from './worker.js';
import { HumanInput, SAFE_BROWSER_KEYS } from './control-contracts.js';
import { assertSafeBrowserUrl, BrowserEgressProxy } from './ssrf-proxy.js';
import { isGoogleSearchChallenge } from './challenge.js';
import { Ledger } from '../core/ledger.js';
import { Fault, requireThat } from '../core/contracts.js';

const NormalizedCoord = z.number().min(0).max(1000);

export const BrowserSizePreset = z.enum(['vertical', 'fullscreen']);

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
  z.strictObject({ action: z.literal('switch_tab'), tab: z.number().int().nonnegative().optional(), tabId: z.uuid().optional() }).refine(value => Boolean(value.tabId) !== (value.tab !== undefined)),
  z.strictObject({ action: z.literal('close_tab'), tabId: z.uuid().optional() }),
  z.strictObject({ action: z.literal('back') }),
  z.strictObject({ action: z.literal('forward') }),
  z.strictObject({ action: z.literal('resize'), size: BrowserSizePreset }),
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
  humanAction?: 'captcha';
}

export interface BrowserViewStatus {
  session: Record<string, unknown> | null;
  sessionId: string | null;
  tabs: BrowserTab[];
  width?: number;
  height?: number;
  crashed?: boolean;
}

export type BrowserViewerFrame = BrowserPageFrame & { frameId: string; sessionId: string };

export interface BrowserSessionOptions {
  profileRoot?: string;
  chromeBinary?: string;
  maxSessions?: number;
  idleMs?: number;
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
  layout?: BrowserViewportPreset | undefined;
  pendingLayoutBump?: boolean | undefined;
  crashed: boolean;
  pendingResize?: { width: number; height: number } | undefined;
  tabs: BrowserTab[];
  lastUsed: number;
  vision?: EphemeralVisionFrame | undefined;
  id: string;
  viewers: number;
  humanWaitUntil?: number;
  statusRequest?: Promise<BrowserStatusPayload>;
  frames: Map<string, { frame: Omit<BrowserPageFrame, 'data'>; viewer: string; deviceId: string }>;
}

interface PendingCreate {
  promise: Promise<Session>;
  abort: AbortController;
  waiters: number;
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
  private worker: BrowserWorker | undefined;
  private sessions = new Map<string, Session>();
  private pendingCreates = new Map<string, PendingCreate>();
  private sessionLocks = new Map<string, Promise<void>>();
  private primaryOwner: string | null = null;
  private busy = new Map<string, AbortController>();
  private closing = new Map<string, Promise<void>>();
  private settling = new Set<Promise<void>>();
  private workByTask = new Map<string, Promise<void>>();
  private held = new Set<string>();
  private clientViewports: Partial<Record<BrowserViewportPreset, { width: number; height: number }>> = {};
  private egressProxy: BrowserEgressProxy | null = null;
  private egressProxyPromise: Promise<BrowserEgressProxy> | null = null;
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private observationSequence = Date.now() * 1000;
  readonly engine: BrowserEngine = 'chromium-headless';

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
        const now = Date.now();
        if (this.busy.has(taskId) || this.held.has(taskId) || session.viewers > 0 || (session.humanWaitUntil ?? 0) > now) continue;
        if (now - session.lastUsed > idleMs) {
          void this.stop(taskId, session.humanWaitUntil ? 'Sign-in wait expired. Reopen the browser to continue.' : 'Idle session closed');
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

  private publish(
    taskId: string,
    state: string,
    mode: Mode,
    action: string,
    show = false,
    layoutUpdate?: { layout?: BrowserViewportPreset; bumpLayout?: boolean },
  ) {
    const previous = this.db.get('browser', taskId), session = this.sessions.get(taskId);
    const previousNonce = previous?.data.showNonce;
    const showNonce = typeof previousNonce === 'number' ? previousNonce : 0;
    const previousLayoutNonce = previous?.data.layoutNonce;
    const layoutNonce = typeof previousLayoutNonce === 'number' ? previousLayoutNonce : 0;
    const layout = layoutUpdate?.layout ?? session?.layout ?? (previous?.data.layout === 'vertical' || previous?.data.layout === 'fullscreen' ? previous.data.layout : null);
    const bumpLayout = Boolean(layoutUpdate?.bumpLayout || session?.pendingLayoutBump);
    if (session?.pendingLayoutBump) session.pendingLayoutBump = false;
    this.db.put('browser', taskId, previous?.revision ?? 0, {
      taskId,
      state,
      mode,
      action,
      visible: ['starting', 'running', 'idle'].includes(state) && (show || previous?.data.visible === true),
      showNonce: show ? showNonce + 1 : showNonce,
      layout,
      layoutNonce: bumpLayout ? layoutNonce + 1 : layoutNonce,
      url: session?.url ?? previous?.data.url ?? '',
      identity: session?.profileOwner === 'primary' ? 'owner-profile' : 'task-profile',
      engine: this.engine,
      width: session?.width ?? previous?.data.width ?? 1280,
      height: session?.height ?? previous?.data.height ?? 720,
      crashed: session?.crashed ?? false,
    });
  }

  private invalidate(session: Session, clearFrames = true) {
    session.observation = ++this.observationSequence;
    session.observed = false;
    session.refs.clear();
    if (clearFrames) session.frames.clear();
    session.vision = undefined;
  }

  private formatObservation(session: Session, payload: BrowserObservationPayload): BrowserObservationResult {
    const challenge = isGoogleSearchChallenge(payload.url);
    const observation = ++this.observationSequence;
    session.observation = observation;
    session.observed = true;
    session.url = payload.url;
    session.width = payload.width || session.width;
    session.height = payload.height || session.height;
    session.crashed = Boolean(payload.crashed);
    session.tabs = payload.tabs ?? [];
    session.refs = new Set(challenge ? [] : payload.elements.map(el => el.ref));
    session.frames.clear();

    if (!challenge && payload.imageBase64 && this.visionEnabled) {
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
      text: challenge ? 'Google Search requires human verification in the current tab.' : payload.text,
      elements: challenge ? [] : payload.elements.map(({ screenBox: _box, ...rest }) => rest),
      tabs: session.tabs,
      width: session.width,
      height: session.height,
      ...(session.crashed ? { crashed: true } : {}),
      ...(payload.scroll ? { scroll: payload.scroll } : {}),
      ...(challenge ? { humanAction: 'captcha' as const } : {}),
      hasScreenshot: !!session.vision,
    };
  }

  private async get(
    taskId: string,
    signal: AbortSignal,
    dimensions?: { width?: number; height?: number },
    options?: { useOwnerProfile?: boolean },
  ): Promise<Session> {
    requireThat(!signal.aborted && !this.closed, 'cancelled');
    requireThat(!this.closing.has(taskId), 'browser_closing', 'Wait for the browser to finish closing.');
    const saved = this.sessions.get(taskId);
    if (saved && saved.driver.isAlive()) return saved;
    if (saved) {
      this.sessions.delete(taskId);
      if (this.primaryOwner === taskId) this.primaryOwner = null;
      await this.cleanupProfileDir(saved.profileOwner, saved.profileDir);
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
    let previousOwner: Session | undefined;
    if (useOwnerProfile) {
      const canOwnPrimary = this.primaryOwner === null || this.primaryOwner === taskId;
      if (canOwnPrimary) {
        this.primaryOwner = taskId;
        profileOwner = 'primary';
        profileDir = primaryDir;
      } else {
        profileOwner = 'cloned';
        previousOwner = this.primaryOwner ? this.sessions.get(this.primaryOwner) : undefined;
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
        } else {
          await mkdir(ephemeralRoot, { recursive: true, mode: 0o700 });
          await chmod(ephemeralRoot, 0o700);
          await mkdir(profileDir, { recursive: true, mode: 0o700 });
          await chmod(profileDir, 0o700);
        }

        const proxyServer = await this.ensureEgressProxy();
        const create = this.options.createDriver ?? ((options: BrowserLaunchOptions) => (this.worker ??= new BrowserWorker()).create(options));
        const width = dimensions?.width ?? 1280;
        const height = dimensions?.height ?? 720;
        const driver = await create({
          profileDir,
          width,
          height,
          ...(this.options.chromeBinary ? { chromeBinary: this.options.chromeBinary } : {}),
          ...(proxyServer ? { proxyServer } : {}),
          signal: createAbort.signal,
        }).catch(error => {
          if (createAbort.signal.aborted || error instanceof Fault) throw error;
          throw new Fault('browser_launch_failed', 'Could not start the server browser. Check the Chromium installation.');
        });

        try {
          createAbort.signal.throwIfAborted();
          requireThat(!this.closed, 'cancelled');
          // Export from the live context so Chromium owns the cookie snapshot.
          if (previousOwner?.driver.isAlive()) {
            const cookies = await previousOwner.driver.exportCookies();
            await driver.importCookies(cookies);
          }
          const session: Session = {
            driver,
            profileOwner,
            profileDir,
            observation: ++this.observationSequence,
            observed: false,
            refs: new Set(),
            url: 'about:blank',
            width: driver.info.width || width,
            height: driver.info.height || height,
            crashed: false,
            tabs: [],
            id: randomUUID(),
            viewers: 0,
            lastUsed: Date.now(),
            frames: new Map(),
          };
          this.sessions.set(taskId, session);
          driver.onClose(() => {
            if (this.sessions.get(taskId) !== session) return;
            this.sessions.delete(taskId);
            if (this.primaryOwner === taskId) this.primaryOwner = null;
            this.busy.get(taskId)?.abort();
            const cleanup = this.cleanupProfileDir(session.profileOwner, session.profileDir)
              .finally(() => { if (this.closing.get(taskId) === cleanup) this.closing.delete(taskId); });
            this.closing.set(taskId, cleanup);
            this.held.delete(taskId);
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

  rememberViewport(layout: BrowserViewportPreset, width: number, height: number) {
    this.clientViewports[layout] = clampBrowserViewport(width, height);
  }

  private presetDimensions(preset: BrowserViewportPreset) {
    return this.clientViewports[preset] ?? BROWSER_VIEWPORT_PRESETS[preset];
  }

  async execute<T>(
    taskId: string,
    mode: Mode,
    action: string,
    signal: AbortSignal,
    work: (session: Session, signal: AbortSignal) => Promise<T>,
    launchOptions?: { useOwnerProfile?: boolean; show?: boolean; requireOpen?: boolean; silent?: boolean; size?: BrowserViewportPreset },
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
    const requestedSize = launchOptions?.size;
    const launchDimensions = requestedSize
      ? this.presetDimensions(requestedSize)
      : launchOptions?.show
        ? this.presetDimensions('vertical')
        : undefined;
    if (!launchOptions?.silent) {
      this.publish(
        taskId,
        'starting',
        mode,
        action,
        launchOptions?.show === true,
        requestedSize ? { layout: requestedSize, bumpLayout: true } : undefined,
      );
    }
    try {
      return await this.withSessionLock(taskId, async () => {
        requireThat(mode === 'human' ? this.held.has(taskId) : !this.held.has(taskId), 'browser_control_held');
        controller.signal.throwIfAborted();
        const session = existing ?? await this.get(taskId, controller.signal, launchDimensions, launchOptions);
        controller.signal.throwIfAborted();
        requireThat(session.driver.isAlive(), 'browser_not_open');
        if (requestedSize) {
          await this.applyPresetUnlocked(session, requestedSize);
        }
        if (!launchOptions?.silent) this.publish(taskId, 'running', mode, action);
        const result = await work(session, controller.signal);
        controller.signal.throwIfAborted();
        session.lastUsed = Date.now();
        if (!launchOptions?.silent) this.publish(taskId, 'idle', mode, 'Ready');
        return result;
      });
    } catch (error) {
      if (!launchOptions?.silent) this.publish(
        taskId,
        controller.signal.aborted ? 'interrupted' : this.sessions.has(taskId) ? 'idle' : 'closed',
        mode,
        error instanceof Fault ? error.message : mode === 'human'
          ? 'Input outcome uncertain. Inspect the page before acting again.'
          : 'Browser action failed. Inspect the page and try again.',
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
    const payload = await session.driver.observe({ includeImage: this.visionEnabled });
    return this.formatObservation(session, payload);
  }

  private async applyPresetUnlocked(session: Session, preset: BrowserViewportPreset): Promise<void> {
    const dims = this.presetDimensions(preset);
    session.layout = preset;
    if (session.pendingResize) return;
    if (session.width !== dims.width || session.height !== dims.height) {
      if (session.driver.resize) {
        const result = await session.driver.resize(dims.width, dims.height);
        session.width = result.width || dims.width;
        session.height = result.height || dims.height;
      } else {
        session.width = dims.width;
        session.height = dims.height;
      }
      this.invalidate(session);
    }
  }

  async open(
    taskId: string,
    url: string,
    signal: AbortSignal,
    options?: { useOwnerProfile?: boolean; show?: boolean; size?: BrowserViewportPreset },
  ): Promise<BrowserObservationResult> {
    this.webUrl(url);
    return this.execute(taskId, 'direct', 'Open page', signal, async session => {
      this.invalidate(session);
      return this.formatObservation(session, await session.driver.act({
        action: 'navigate', url, includeImage: this.visionEnabled,
      }));
    }, options);
  }

  private async resizeUnlocked(
    taskId: string,
    session: Session,
    width: number,
    height: number,
    layout?: BrowserViewportPreset,
  ): Promise<{ width: number; height: number; queued: boolean }> {
    const { width: clampedW, height: clampedH } = clampBrowserViewport(width, height);
    if (layout) {
      this.rememberViewport(layout, clampedW, clampedH);
      session.layout = layout;
    }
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

  /** An explicit desktop launch can use the saved owner profile. */
  async openForHuman(taskId: string, url?: string, dimensions?: { width?: number; height?: number }) {
    if (url) this.webUrl(url);
    return this.withSessionLock(taskId, async () => {
      const session = await this.get(taskId, new AbortController().signal, dimensions, { useOwnerProfile: true });
      this.publish(taskId, 'idle', 'human', 'Browser ready', true);
      if (url && session.url !== url) await session.driver.interact({ action: 'navigate', url });
      await this.refreshStatus(session);
      this.invalidate(session);
      session.lastUsed = Date.now();
      return { url: session.url, width: session.width, height: session.height, sessionId: session.id };
    });
  }

  /** Dynamically resize the browser viewport to match the client Split / Full-window pane. */
  async resize(taskId: string, width: number, height: number, layout?: BrowserViewportPreset): Promise<{ width: number; height: number; queued: boolean }> {
    const initial = this.sessions.get(taskId);
    requireThat(initial && initial.driver.isAlive(), 'browser_not_open');
    const { width: clampedW, height: clampedH } = clampBrowserViewport(width, height);
    if (layout) this.rememberViewport(layout, clampedW, clampedH);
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
      return this.resizeUnlocked(taskId, session, clampedW, clampedH, layout);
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
    if (input.action === 'resize') {
      this.invalidate(session);
      await this.applyPresetUnlocked(session, input.size);
      session.pendingLayoutBump = true;
      return this.observe(session);
    }
    // Immediately invalidate so any parallel call in the same LLM turn fails closed.
    const tabId = input.action === 'switch_tab' && input.tab !== undefined
      ? session.tabs.find(tab => tab.tab === input.tab)?.tabId
      : undefined;
    if (input.action === 'switch_tab' && input.tab !== undefined) requireThat(tabId, 'browser_tab_not_found');
    this.invalidate(session);
    const payload = await session.driver.act({
      ...input,
      ...(tabId ? { tabId } : {}),
      includeImage: this.visionEnabled,
    });
    return this.formatObservation(session, payload);
  }

  /** Pop the latest ephemeral screenshot for a tool return without writing base64 into SQLite. */
  consumeVision(taskId: string, observation?: number): EphemeralVisionFrame | null {
    const session = this.sessions.get(taskId);
    if (!session?.vision || this.held.has(taskId)) return null;
    if (observation !== undefined && session.vision.observation !== observation) return null;
    const frame = session.vision;
    session.vision = undefined;
    return frame;
  }

  async capture(session: Session): Promise<Buffer> {
    const shot = await session.driver.screenshot({ format: 'png' });
    return Buffer.from(shot.imageBase64, 'base64');
  }

  sessionId(taskId: string): string | undefined {
    const session = this.sessions.get(taskId);
    return session?.driver.isAlive() ? session.id : undefined;
  }

  awaitHuman(taskId: string) {
    const session = this.sessions.get(taskId);
    if (!session || (session.humanWaitUntil ?? 0) > Date.now()) return false;
    session.humanWaitUntil = Date.now() + 30 * 60_000;
    return true;
  }

  async hasSearchChallenge(taskId: string): Promise<boolean> {
    return this.withSessionLock(taskId, async () => {
      const session = this.sessions.get(taskId);
      if (!session?.driver.isAlive()) return false;
      await this.refreshStatus(session);
      return isGoogleSearchChallenge(session.url);
    });
  }

  isAwaitingSearchVerification(taskId: string): boolean {
    const session = this.sessions.get(taskId);
    return Boolean(session?.driver.isAlive() && isGoogleSearchChallenge(session.url));
  }

  clearHumanWait(taskId: string) {
    const session = this.sessions.get(taskId);
    if (session) delete session.humanWaitUntil;
  }

  private async refreshStatus(session: Session) {
    const pending = session.statusRequest ??= session.driver.status();
    try {
      const status = await pending;
      session.url = status.url;
      session.tabs = status.tabs;
      session.width = status.width;
      session.height = status.height;
      session.crashed = Boolean(status.crashed);
    } finally {
      if (session.statusRequest === pending) delete session.statusRequest;
    }
  }

  async viewStatus(taskId: string): Promise<BrowserViewStatus> {
    const saved = this.db.get('browser', taskId)?.data ?? null;
    const session = this.sessions.get(taskId);
    if (!session?.driver.isAlive()) return { session: saved, sessionId: null, tabs: [] };
    await this.refreshStatus(session).catch(() => {});
    if (this.sessions.get(taskId) !== session) return this.viewStatus(taskId);
    return {
      session: { ...saved, url: session.url, width: session.width, height: session.height, crashed: session.crashed },
      sessionId: session.id, tabs: session.tabs, width: session.width, height: session.height, crashed: session.crashed,
    };
  }

  async watchPage(
    taskId: string, sessionId: string, tabId: string, deviceId: string,
    receive: (frame: BrowserViewerFrame) => void,
    authorize: () => boolean,
  ): Promise<() => void> {
    const session = this.sessions.get(taskId);
    requireThat(session?.id === sessionId && session.driver.isAlive(), 'browser_not_open');
    const viewer = randomUUID();
    session.viewers++;
    let stop: () => void;
    try {
      stop = await session.driver.watch(tabId, frame => {
        if (this.sessions.get(taskId) !== session || !authorize()) return;
        const frameId = randomUUID();
        const { data, ...metadata } = frame;
        session.frames.set(frameId, { frame: metadata, viewer, deviceId });
        while (session.frames.size > 128) session.frames.delete(session.frames.keys().next().value!);
        receive({ ...metadata, data, frameId, sessionId });
      });
    } catch (error) {
      session.viewers--;
      throw error;
    }
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      session.viewers--;
      session.lastUsed = Date.now();
      for (const [id, frame] of session.frames) if (frame.viewer === viewer) session.frames.delete(id);
      stop();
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
    this.refreshObservation(taskId);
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
    if (session) { this.invalidate(session, false); session.lastUsed = Date.now(); }
  }
  release(taskId: string) {
    this.held.delete(taskId);
    this.refreshObservation(taskId);
  }

  async setOwnerControl(taskId: string, enabled: boolean) {
    const session = this.sessions.get(taskId);
    if (session?.driver.isAlive()) await session.driver.setOwnerControl(enabled);
  }

  async humanInput(
    taskId: string, deviceId: string, sessionId: string, tabId: string, frameId: string | undefined,
    input: z.infer<typeof HumanInput>, authorized: () => boolean,
  ) {
    const run = async (session: Session) => {
      requireThat(authorized() && session.id === sessionId, 'invalid_browser_lease');
      const status = await session.driver.status();
      const tab = status.tabs.find(item => item.tabId === tabId);
      requireThat(tab || input.action === 'new_tab', 'browser_tab_not_found');
      requireThat(authorized() && this.sessions.get(taskId) === session, 'invalid_browser_lease');
      if ((input.action === 'stop' || input.action === 'dialog')) {
        await session.driver.interact({ ...input, tabId });
        return { applied: true };
      }
      const params: Record<string, unknown> = { ...input, tabId };
      if (input.action === 'click' || input.action === 'drag' || input.action === 'scroll' || input.action === 'move') {
        const entry = frameId ? session.frames.get(frameId) : undefined;
        requireThat(
          tab && entry?.deviceId === deviceId && entry.frame.tabId === tabId &&
          entry.frame.document === tab.document && entry.frame.viewport === tab.viewport,
          'stale_browser_frame', 'Wait for a fresh frame before acting.',
        );
        Object.assign(params, { document: entry.frame.document, viewport: entry.frame.viewport });
      }
      if (input.action === 'text') params.action = 'type';
      if (input.action === 'key') params.action = 'press';
      if (input.action === 'navigate') this.webUrl(input.url);
      if (input.action === 'reload') requireThat(tab?.active, 'browser_tab_not_found');
      await session.driver.interact(params);
      await this.refreshStatus(session).catch(() => {});
      return { applied: true };
    };
    if ((input.action === 'stop' || input.action === 'dialog')) {
      const session = this.sessions.get(taskId);
      requireThat(session, 'browser_not_open');
      return run(session);
    }
    return this.execute(taskId, 'human', 'Owner browser input', new AbortController().signal, run, { requireOpen: true, silent: true });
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
    if (this.db.get('browser', taskId)) this.publish(taskId, 'closed', 'direct', reason);
    if (session) {
      const closed = session.driver
        .close()
        .catch(() => {})
        .then(() => this.cleanupProfileDir(session.profileOwner, session.profileDir))
        .finally(() => {
          if (this.primaryOwner === taskId) this.primaryOwner = null;
          this.closing.delete(taskId);
        });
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
    await this.worker?.close();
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
