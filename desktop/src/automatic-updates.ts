export interface BundledReleaseSummary {
  id: string;
  commit?: string | null;
  builtAt?: string | null;
  size: number;
  sha256: string;
  sequence?: number | null;
  piVersion?: string | null;
  extensions?: { name: string; version: string }[];
  signed?: boolean;
}

export interface ServerUpdateStatus {
  schema: 2;
  updaterReady: boolean;
  currentRelease: string | null;
  previousRelease: string | null;
  state: 'idle' | 'running' | 'succeeded' | 'rolled_back' | 'failed' | string;
  stage: string;
  operationId: string | null;
  targetRelease: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  logTail: string | null;
  releases: string[];
}

export interface MigrationCapability {
  available: boolean;
  target: string | null;
  needsPassword: boolean;
}

export interface ServerUpdateEntry {
  environmentId: string;
  bundled: BundledReleaseSummary | null;
  server: ServerUpdateStatus | null;
  migration: MigrationCapability | null;
  updateAvailable: boolean;
  legacySigning?: boolean;
  busy: boolean;
  migrating: boolean;
  restarting: boolean;
  error: string;
}

export interface AutomaticUpdatesInput {
  native: boolean;
  recordedPreview: boolean;
  environments: { environmentId: string; retired?: boolean }[];
  connections: Record<string, {
    connected: boolean;
    updateRequired?: boolean;
    error?: string;
    retired?: boolean;
    info?: { pending?: boolean; pendingError?: string | null } | null;
  }>;
}

export interface AutomaticUpdatesSnapshot {
  servers: Record<string, ServerUpdateEntry>;
  autoUpdate: Record<string, boolean>;
}

export type UpdateCommand =
  | 'server_update_status'
  | 'server_update_check'
  | 'server_update_apply'
  | 'server_update_migrate'
  | 'server_update_rollback';

const STORAGE_KEY = 'outpost.serverAutoUpdate.v2';
export const activePollIntervalMs = 2000;

export const automaticUpdatesAllowed = (input: AutomaticUpdatesInput) => input.native && !input.recordedPreview;

export function automaticUpdateTargets(input: AutomaticUpdatesInput): string[] {
  return [...new Set(
    input.environments
      .filter(env => env.environmentId && !env.retired && !input.connections[env.environmentId]?.retired)
      .map(env => env.environmentId),
  )].sort();
}

export function automaticUpdateConnections(input: AutomaticUpdatesInput): string[] {
  return automaticUpdateTargets(input).filter(id => {
    const conn = input.connections[id];
    const eligible = Boolean(conn?.connected || conn?.updateRequired || conn?.error === 'invalid_signature');
    return Boolean(eligible && conn?.info && !conn.info.pending && !conn.info.pendingError);
  });
}

function readAutoPrefs(storage?: Pick<Storage, 'getItem'> | null): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, value]) => typeof value === 'boolean') as [string, boolean][],
    );
  } catch {
    return {};
  }
}

function writeAutoPrefs(prefs: Record<string, boolean>, storage?: Pick<Storage, 'setItem'> | null) {
  if (!storage) return;
  try { storage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch { /* ignore storage quota errors */ }
}

interface ControllerOptions {
  input: () => AutomaticUpdatesInput;
  invoke: <T = unknown>(command: UpdateCommand, args?: Record<string, unknown>) => Promise<T>;
  onUpgraded?: (envId: string) => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  schedule?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface StatusReply {
  environmentId: string;
  bundled: BundledReleaseSummary;
  server: ServerUpdateStatus;
  updateAvailable: boolean;
  migration?: MigrationCapability | null;
  legacySigning?: boolean;
}

export function createServerUpdatesController({
  input,
  invoke,
  onUpgraded,
  storage = typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null,
  schedule = setTimeout,
  cancel = clearTimeout,
}: ControllerOptions) {
  let snapshot: AutomaticUpdatesSnapshot = {
    servers: {},
    autoUpdate: readAutoPrefs(storage),
  };
  const listeners = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inflight = new Set<string>();
  const autoAttempted = new Map<string, string>(); // envId -> bundled.id already auto-pushed once
  let running = false;

  const notify = () => { listeners.forEach(fn => fn()); };

  const setServer = (envId: string, patch: Partial<ServerUpdateEntry>) => {
    const prev: ServerUpdateEntry = snapshot.servers[envId] ?? {
      environmentId: envId,
      bundled: null,
      server: null,
      migration: null,
      updateAvailable: false,
      busy: false,
      migrating: false,
      restarting: false,
      error: '',
    };
    snapshot = {
      ...snapshot,
      servers: { ...snapshot.servers, [envId]: { ...prev, ...patch } },
    };
    notify();
  };

  const clearTimer = (envId: string) => {
    const timer = timers.get(envId);
    if (timer !== undefined) cancel(timer);
    timers.delete(envId);
  };

  const armPoll = (envId: string, delay = activePollIntervalMs) => {
    clearTimer(envId);
    if (!running || !automaticUpdatesAllowed(input())) return;
    timers.set(envId, schedule(() => {
      timers.delete(envId);
      void pollStatus(envId, true);
    }, delay));
  };

  async function pollStatus(envId: string, expectRestart = false): Promise<ServerUpdateEntry | null> {
    if (!running || !automaticUpdatesAllowed(input()) || inflight.has(envId)) {
      return snapshot.servers[envId] ?? null;
    }
    inflight.add(envId);
    try {
      const prev = snapshot.servers[envId];
      const wasUpdateOnly = Boolean(prev?.legacySigning || prev?.migrating || input().connections[envId]?.updateRequired);
      const reply = await invoke<StatusReply>('server_update_status', { environmentId: envId });
      if (!running) return null;
      const isRunning = reply.server?.state === 'running';
      const legacySigning = Boolean(reply.legacySigning);
      setServer(envId, {
        bundled: reply.bundled,
        server: reply.server,
        migration: reply.migration ?? null,
        updateAvailable: Boolean(reply.updateAvailable),
        legacySigning,
        busy: isRunning,
        migrating: false,
        restarting: false,
        error: '',
      });
      if (wasUpdateOnly && !legacySigning && !isRunning) {
        onUpgraded?.(envId);
      }
      if (isRunning) {
        armPoll(envId);
      } else if (
        snapshot.autoUpdate[envId]
        && reply.updateAvailable
        && reply.server?.updaterReady
        && reply.bundled?.id
        && autoAttempted.get(envId) !== reply.bundled.id
        && reply.server.state !== 'rolled_back'
        && reply.server.state !== 'failed'
      ) {
        autoAttempted.set(envId, reply.bundled.id);
        inflight.delete(envId);
        await apply(envId);
        return snapshot.servers[envId] ?? null;
      }
      return snapshot.servers[envId] ?? null;
    } catch (err) {
      if (!running) return null;
      const prev = snapshot.servers[envId];
      // During the ~2–4s systemd restart window, keep polling cleanly instead of alarming the user.
      if (expectRestart || prev?.restarting || prev?.server?.state === 'running') {
        setServer(envId, { restarting: true, busy: true, error: '' });
        armPoll(envId);
      } else {
        setServer(envId, {
          busy: false,
          restarting: false,
          error: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Could not check server update status',
        });
      }
      return snapshot.servers[envId] ?? null;
    } finally {
      inflight.delete(envId);
    }
  }

  async function apply(envId: string): Promise<boolean> {
    if (!running || !automaticUpdatesAllowed(input()) || inflight.has(envId)) return false;
    clearTimer(envId);
    inflight.add(envId);
    setServer(envId, { busy: true, restarting: false, error: '' });
    try {
      await invoke('server_update_apply', { environmentId: envId });
      if (!running) return false;
      const prev = snapshot.servers[envId];
      setServer(envId, {
        busy: true,
        restarting: true,
        error: '',
        server: prev?.server
          ? { ...prev.server, state: 'running', stage: 'Uploading and applying release on server...', error: null, logTail: null }
          : null,
      });
      armPoll(envId, 1500);
      return true;
    } catch (err) {
      if (running) {
        setServer(envId, {
          busy: false,
          restarting: false,
          error: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Could not start server update',
        });
      }
      return false;
    } finally {
      inflight.delete(envId);
    }
  }

  async function migrate(envId: string): Promise<boolean> {
    if (!running || !automaticUpdatesAllowed(input()) || inflight.has(envId)) return false;
    clearTimer(envId);
    inflight.add(envId);
    const prev = snapshot.servers[envId];
    setServer(envId, {
      busy: true,
      migrating: true,
      restarting: false,
      error: '',
      server: prev?.server
        ? { ...prev.server, state: 'running', stage: 'Migrating server to v2 updater and installing release…', error: null, logTail: null }
        : null,
    });
    try {
      const reply = await invoke<{ ok?: boolean; error?: string | null; status?: ServerUpdateStatus | null }>('server_update_migrate', { environmentId: envId });
      if (!running) return false;
      if (reply && reply.ok === false) {
        const cur = snapshot.servers[envId];
        setServer(envId, {
          busy: false,
          migrating: false,
          restarting: false,
          server: reply.status
            ? { ...(cur?.server ?? reply.status), ...reply.status, updaterReady: cur?.server?.updaterReady ?? false }
            : (cur?.server ? { ...cur.server, state: 'failed', error: reply.error ?? 'Server migration failed' } : null),
          error: reply.error ?? 'Server migration failed',
        });
        // Re-check status in the background so if the server actually came up on v2, updaterReady updates accurately.
        armPoll(envId, 1500);
        return false;
      }
      setServer(envId, {
        busy: true,
        migrating: false,
        restarting: true,
        error: '',
      });
      inflight.delete(envId);
      await pollStatus(envId, true);
      return true;
    } catch (err) {
      if (running) {
        const cur = snapshot.servers[envId];
        setServer(envId, {
          busy: false,
          migrating: false,
          restarting: false,
          server: cur?.server ? { ...cur.server, state: 'idle' } : null,
          error: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Server migration failed',
        });
      }
      return false;
    } finally {
      inflight.delete(envId);
    }
  }

  async function rollback(envId: string): Promise<boolean> {
    if (!running || !automaticUpdatesAllowed(input()) || inflight.has(envId)) return false;
    clearTimer(envId);
    inflight.add(envId);
    setServer(envId, { busy: true, restarting: false, error: '' });
    try {
      await invoke('server_update_rollback', { environmentId: envId });
      if (!running) return false;
      const prev = snapshot.servers[envId];
      setServer(envId, {
        busy: true,
        restarting: true,
        error: '',
        server: prev?.server
          ? { ...prev.server, state: 'running', stage: 'Rolling back to previous release...', error: null, logTail: null }
          : null,
      });
      armPoll(envId, 1500);
      return true;
    } catch (err) {
      if (running) {
        setServer(envId, {
          busy: false,
          restarting: false,
          error: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Could not roll back server release',
        });
      }
      return false;
    } finally {
      inflight.delete(envId);
    }
  }

  function checkConnected() {
    if (!running || !automaticUpdatesAllowed(input())) return;
    for (const envId of automaticUpdateConnections(input())) {
      void pollStatus(envId, false);
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      if (running) return;
      running = true;
      checkConnected();
    },
    stop() {
      running = false;
      for (const envId of [...timers.keys()]) clearTimer(envId);
    },
    connectionsChanged() {
      checkConnected();
    },
    check: (envId: string) => pollStatus(envId, false),
    refreshAll: () => { checkConnected(); },
    apply,
    migrate,
    rollback,
    setAutoUpdate(envId: string, enabled: boolean) {
      const next = { ...snapshot.autoUpdate, [envId]: enabled };
      snapshot = { ...snapshot, autoUpdate: next };
      writeAutoPrefs(next, storage);
      if (enabled) autoAttempted.delete(envId);
      notify();
      if (enabled && automaticUpdateConnections(input()).includes(envId)) {
        void pollStatus(envId, false);
      }
    },
  };
}
