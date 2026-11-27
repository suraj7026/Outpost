import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  automaticUpdateConnections,
  automaticUpdatesAllowed,
  automaticUpdateTargets,
  createServerUpdatesController,
  type AutomaticUpdatesInput,
  type ServerUpdateStatus,
  type UpdateCommand,
} from '../src/automatic-updates.ts';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

function makeStatus(overrides: Partial<ServerUpdateStatus> = {}): ServerUpdateStatus {
  return {
    schema: 2,
    updaterReady: true,
    currentRelease: 'host-' + '1'.repeat(20),
    previousRelease: null,
    state: 'idle',
    stage: 'Ready',
    operationId: null,
    targetRelease: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    error: null,
    logTail: null,
    releases: ['host-' + '1'.repeat(20)],
    ...overrides,
  };
}

function makeInput(connectedIds: string[] = ['alpha']): AutomaticUpdatesInput {
  const all = [...new Set([...connectedIds, 'alpha', 'beta'])];
  return {
    native: true,
    recordedPreview: false,
    environments: all.map(environmentId => ({ environmentId })),
    connections: Object.fromEntries(
      all.map(id => [id, { connected: connectedIds.includes(id), info: connectedIds.includes(id) ? {} : null }]),
    ),
  };
}

test('targets and connected environments exclude retired and pending connections', () => {
  const input: AutomaticUpdatesInput = {
    native: true,
    recordedPreview: false,
    environments: [{ environmentId: 'a' }, { environmentId: 'b', retired: true }, { environmentId: 'c' }],
    connections: {
      a: { connected: true, info: {} },
      b: { connected: true, info: {} },
      c: { connected: true, info: { pending: true } },
    },
  };
  assert.equal(automaticUpdatesAllowed(input), true);
  assert.deepEqual(automaticUpdateTargets(input), ['a', 'c']);
  assert.deepEqual(automaticUpdateConnections(input), ['a']);
});

test('checks connected servers on start, applies update on demand, and polls cleanly through brief restart', async () => {
  const calls: { command: UpdateCommand; args?: Record<string, unknown> }[] = [];
  const pendingTimers: (() => void)[] = [];
  let phase: 'before' | 'restarting' | 'after' = 'before';
  const bundled = { id: 'host-' + '2'.repeat(20), size: 1024, sha256: 'a'.repeat(64), piVersion: '1.5.2' };

  const ctrl = createServerUpdatesController({
    input: () => makeInput(['alpha']),
    storage: memoryStorage(),
    schedule: cb => { pendingTimers.push(cb); return pendingTimers.length as unknown as ReturnType<typeof setTimeout>; },
    cancel: () => {},
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === 'server_update_status') {
        if (phase === 'restarting') throw new Error('Connection reset during systemd restart');
        const current = phase === 'after' ? bundled.id : 'host-' + '1'.repeat(20);
        return {
          environmentId: 'alpha',
          bundled,
          server: makeStatus({
            currentRelease: current,
            previousRelease: phase === 'after' ? 'host-' + '1'.repeat(20) : null,
            state: phase === 'after' ? 'succeeded' : 'idle',
          }),
          updateAvailable: current !== bundled.id,
        } as never;
      }
      if (command === 'server_update_apply') {
        phase = 'restarting';
        return { ok: true, started: true, releaseId: bundled.id } as never;
      }
      throw new Error(`Unexpected command: ${command}`);
    },
  });

  ctrl.start();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().servers.alpha?.updateAvailable, true);
  assert.equal(calls.length, 1);

  const started = await ctrl.apply('alpha');
  assert.equal(started, true);
  assert.equal(ctrl.getSnapshot().servers.alpha?.busy, true);

  // First poll hits transient restart error -> stays restarting with no alarming error.
  pendingTimers.shift()?.();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().servers.alpha?.restarting, true);
  assert.equal(ctrl.getSnapshot().servers.alpha?.error, '');

  // Second poll succeeds after services return on new release.
  phase = 'after';
  pendingTimers.shift()?.();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().servers.alpha?.busy, false);
  assert.equal(ctrl.getSnapshot().servers.alpha?.updateAvailable, false);
  assert.equal(ctrl.getSnapshot().servers.alpha?.server?.currentRelease, bundled.id);
  ctrl.stop();
});

test('auto-update pushes once when enabled and connected, and never loops on rolled_back releases', async () => {
  const storage = memoryStorage();
  let applyCount = 0;
  let state: ServerUpdateStatus['state'] = 'idle';
  const bundled = { id: 'host-' + '3'.repeat(20), size: 2048, sha256: 'b'.repeat(64) };

  const ctrl = createServerUpdatesController({
    input: () => makeInput(['alpha']),
    storage,
    schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    cancel: () => {},
    invoke: async command => {
      if (command === 'server_update_status') {
        return {
          environmentId: 'alpha',
          bundled,
          server: makeStatus({ state, error: state === 'rolled_back' ? 'Health check failed' : null }),
          updateAvailable: true,
        } as never;
      }
      if (command === 'server_update_apply') {
        applyCount += 1;
        state = 'rolled_back';
        return { ok: true, started: true } as never;
      }
      throw new Error(`Unexpected ${command}`);
    },
  });

  ctrl.start();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(applyCount, 0, 'Does not auto-apply while auto-update is off');

  ctrl.setAutoUpdate('alpha', true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(applyCount, 1, 'Auto-applies once when enabled on a connected ready server');

  // Subsequent checks do not re-push the same rolled-back release.
  await ctrl.check('alpha');
  assert.equal(applyCount, 1);
  ctrl.stop();
});

test('in-app migrate invokes server_update_migrate and refreshes status to updaterReady', async () => {
  const calls: UpdateCommand[] = [];
  let migrated = false;
  const bundled = { id: 'host-' + '4'.repeat(20), size: 4096, sha256: 'd'.repeat(64) };

  const ctrl = createServerUpdatesController({
    input: () => makeInput(['alpha']),
    storage: memoryStorage(),
    schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    cancel: () => {},
    invoke: async command => {
      calls.push(command);
      if (command === 'server_update_status') {
        return {
          environmentId: 'alpha',
          bundled,
          migration: { available: true, target: 'ubuntu@10.0.0.5:22', needsPassword: false },
          server: makeStatus({
            updaterReady: migrated,
            currentRelease: migrated ? bundled.id : 'host-' + '1'.repeat(20),
            state: migrated ? 'succeeded' : 'idle',
          }),
          updateAvailable: !migrated,
        } as never;
      }
      if (command === 'server_update_migrate') {
        migrated = true;
        return { ok: true, migrated: true, applied: true } as never;
      }
      throw new Error(`Unexpected ${command}`);
    },
  });

  ctrl.start();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().servers.alpha?.server?.updaterReady, false);
  assert.equal(ctrl.getSnapshot().servers.alpha?.migration?.available, true);

  const ok = await ctrl.migrate('alpha');
  assert.equal(ok, true);
  assert.equal(ctrl.getSnapshot().servers.alpha?.server?.updaterReady, true);
  assert.equal(ctrl.getSnapshot().servers.alpha?.updateAvailable, false);
  assert.deepEqual(calls, ['server_update_status', 'server_update_migrate', 'server_update_status']);
  ctrl.stop();
});

test('updateRequired servers are checked for updates and trigger onUpgraded once legacySigning clears', async () => {
  let legacySigning = true;
  const upgraded: string[] = [];
  const bundled = { id: 'host-' + '5'.repeat(20), size: 4096, sha256: 'e'.repeat(64) };
  const input: AutomaticUpdatesInput = {
    native: true,
    recordedPreview: false,
    environments: [{ environmentId: 'legacy-srv' }],
    connections: {
      'legacy-srv': { connected: false, updateRequired: true, info: {} },
    },
  };
  assert.deepEqual(automaticUpdateConnections(input), ['legacy-srv']);

  const ctrl = createServerUpdatesController({
    input: () => input,
    storage: memoryStorage(),
    onUpgraded: id => { upgraded.push(id); },
    schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    cancel: () => {},
    invoke: async command => {
      if (command === 'server_update_status') {
        return {
          environmentId: 'legacy-srv',
          bundled,
          legacySigning,
          server: makeStatus({
            updaterReady: true,
            currentRelease: legacySigning ? 'host-' + '1'.repeat(20) : bundled.id,
            state: legacySigning ? 'idle' : 'succeeded',
          }),
          updateAvailable: legacySigning,
        } as never;
      }
      if (command === 'server_update_apply') {
        legacySigning = false;
        return { ok: true, started: true, releaseId: bundled.id } as never;
      }
      throw new Error(`Unexpected ${command}`);
    },
  });

  ctrl.start();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().servers['legacy-srv']?.legacySigning, true);
  assert.deepEqual(upgraded, []);

  await ctrl.apply('legacy-srv');
  await ctrl.check('legacy-srv');
  assert.equal(ctrl.getSnapshot().servers['legacy-srv']?.legacySigning, false);
  assert.deepEqual(upgraded, ['legacy-srv']);
  ctrl.stop();
});
