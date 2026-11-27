import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import { MAX_PROFILE_BYTES, PiProfile } from './profile.js';
import { credentialStore } from './credential-store.js';
import { AuthFlows } from './auth-flows.js';

const compatibleConfig = {
  providerId: 'fixture-provider',
  baseUrl: 'https://example.test/v1',
  api: 'openai-completions',
  models: [{ id: 'model-1', name: 'Model 1', contextWindow: 8192, maxTokens: 1024 }],
};

function getDeadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(child.pid && child.pid > 1);
  return child.pid;
}

test('Section 7: PiProfile reclaims stale dead-PID lock but refuses live-PID or fresh locks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-profile-lock-'));
  const profile = new PiProfile(dir, 'test-release', new Map(), 1000);
  const lockDir = join(dir, '.outpost-configuration-lock');
  try {
    const deadPid = getDeadPid();

    // 1. Live PID + old startedAt MUST NOT be reclaimed.
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60_000 }));
    await assert.rejects(profile.configure(compatibleConfig, profile.generation()), /pi_configuration_busy/);
    assert.equal(existsSync(lockDir), true);

    // 2. Dead PID + fresh startedAt (under threshold) MUST NOT be reclaimed yet.
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, startedAt: Date.now() }));
    await assert.rejects(profile.configure(compatibleConfig, profile.generation()), /pi_configuration_busy/);

    // 3. Dead PID + old startedAt (past threshold) IS reclaimed atomically and operation succeeds!
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, startedAt: Date.now() - 60_000 }));
    const res = await profile.configure(compatibleConfig, profile.generation());
    assert.equal(typeof res.generation, 'string');
    assert.equal(existsSync(lockDir), false, 'Reclaimed lock is released after mutation');

    // 4. Stale ownerless lock directory (from crash before writing owner.json) IS reclaimed when old.
    mkdirSync(lockDir, { mode: 0o700 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockDir, oldTime, oldTime);
    const updated = await profile.configure({ ...compatibleConfig, baseUrl: 'https://updated.test/v1' }, profile.generation());
    assert.notEqual(updated.generation, res.generation);
    assert.equal(existsSync(lockDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Section 7: importCredential commits auth.json before models.json and rolls back auth.json if models.json fails', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-profile-import-'));
  const profile = new PiProfile(dir);
  try {
    // Case A: auth.json fails -> models.json must NOT be written (no split-brain).
    mkdirSync(join(dir, 'auth.json'), { mode: 0o700 });
    await assert.rejects(
      profile.importCredential('fixture-provider', 'new-secret', compatibleConfig, profile.generation(), () => true),
    );
    assert.equal(existsSync(join(dir, 'models.json')), false, 'models.json must not be created if auth.json fails');
    rmSync(join(dir, 'auth.json'), { recursive: true, force: true });

    // Seed an existing provider cleanly.
    const store = await credentialStore(dir);
    await profile.importCredential('existing-provider', 'original-secret', {
      ...compatibleConfig,
      providerId: 'existing-provider',
    }, profile.generation(), () => true);
    assert.equal((await store.read('existing-provider') as { key?: string } | undefined)?.key, 'original-secret');
    const seededModels = readFileSync(join(dir, 'models.json'), 'utf8');

    // Case B1: brand-new provider where models.json commit fails AFTER auth.json commits -> auth.json rolled back (deleted).
    const origGeneration = profile.generation.bind(profile);
    const expected1 = origGeneration();
    let genCalls = 0;
    let sawAuthCommittedBeforeModels = false;
    const genMock1 = t.mock.method(profile, 'generation', () => {
      genCalls++;
      // Call 1: mutate() entry check; Call 2: inside store.modify(); Call 3: AFTER auth.json commit, BEFORE models.json rename!
      if (genCalls === 3) {
        const authRaw = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')) as Record<string, { key?: string }>;
        sawAuthCommittedBeforeModels = authRaw['brand-new']?.key === 'brand-new-secret'
          && readFileSync(join(dir, 'models.json'), 'utf8') === seededModels;
        return 'concurrent-models-change';
      }
      return origGeneration();
    });
    await assert.rejects(
      profile.importCredential('brand-new', 'brand-new-secret', {
        ...compatibleConfig,
        providerId: 'brand-new',
        baseUrl: 'https://brand-new.test/v1',
      }, expected1, () => true),
      /transfer_destination_changed/,
    );
    genMock1.mock.restore();
    assert.equal(sawAuthCommittedBeforeModels, true, 'auth.json must commit before models.json rename');
    assert.equal(await store.read('brand-new'), undefined, 'Newly written auth.json entry must be rolled back on models.json failure');
    assert.equal(readFileSync(join(dir, 'models.json'), 'utf8'), seededModels);

    // Case B2: existing provider replacement where models.json commit fails AFTER auth.json commits -> auth.json restored to original-secret.
    const expected2 = origGeneration();
    genCalls = 0;
    let sawUpdatedAuthBeforeModels = false;
    const genMock2 = t.mock.method(profile, 'generation', () => {
      genCalls++;
      if (genCalls === 3) {
        const authRaw = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')) as Record<string, { key?: string }>;
        sawUpdatedAuthBeforeModels = authRaw['existing-provider']?.key === 'replacement-secret'
          && readFileSync(join(dir, 'models.json'), 'utf8') === seededModels;
        return 'concurrent-models-change';
      }
      return origGeneration();
    });
    await assert.rejects(
      profile.importCredential('existing-provider', 'replacement-secret', {
        ...compatibleConfig,
        providerId: 'existing-provider',
        baseUrl: 'https://replaced.test/v1',
      }, expected2, () => true),
      /transfer_destination_changed/,
    );
    genMock2.mock.restore();
    assert.equal(sawUpdatedAuthBeforeModels, true, 'auth.json must commit before models.json rename on replacement');
    assert.equal((await store.read('existing-provider') as { key?: string } | undefined)?.key, 'original-secret', 'Existing credential must be restored on models.json failure');
    assert.equal(readFileSync(join(dir, 'models.json'), 'utf8'), seededModels);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Section 7: PiProfile writes .outpost-maintenance.json atomically and rejects >4MB files via fstat before reading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-profile-bounds-'));
  const profile = new PiProfile(dir);
  try {
    const owner = randomUUID(), opId = randomUUID();
    profile.holdMaintenance(owner, opId);
    assert.equal(profile.maintenance, true);
    assert.equal(statSync(join(dir, '.outpost-maintenance.json')).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
    assert.throws(() => profile.holdMaintenance(randomUUID(), opId), /maintenance_already_active/);
    profile.holdMaintenance(owner, opId); // idempotent for same owner+op
    assert.throws(() => profile.releaseMaintenance(randomUUID(), opId), /maintenance_owner_mismatch/);
    profile.releaseMaintenance(owner, opId);
    assert.equal(profile.maintenance, false);

    // Sparse file > 4 MiB is rejected immediately via fstatSync before reading into memory.
    const bigModels = join(dir, 'models.json');
    writeFileSync(bigModels, '');
    truncateSync(bigModels, MAX_PROFILE_BYTES + 1);
    assert.throws(() => profile.generation(), /pi_configuration_too_large/);
    rmSync(bigModels);

    // Symlink models.json is rejected.
    const target = join(dir, 'other.json');
    writeFileSync(target, '{}');
    symlinkSync(target, bigModels);
    assert.throws(() => profile.generation(), /pi_profile_regular_file_required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Section 9: AuthFlows does not emit unhandledRejection if confirmation prompt fails before commitPrompt assignment', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const flows = new AuthFlows(
    async () => ({
      getProvider: () => ({
        id: 'fixture-auth',
        name: 'Fixture',
        auth: {
          apiKey: {
            name: 'API Key',
            login: async (interaction: AuthInteraction) => {
              // Start a dangling prompt without awaiting it so flow.pending is already occupied when login() returns!
              void interaction.prompt({ type: 'text', message: 'dangling' }).catch(() => {});
              return { type: 'api_key', key: 'secret-key' };
            },
          },
        },
      }) as never,
      login: async () => { throw new Error('unused'); },
    }),
    {
      generation: () => 'gen-1',
      save: async () => {},
    },
  );
  const owner = randomUUID(), flowId = randomUUID();
  try {
    flows.start(owner, flowId, 'fixture-auth', 'api_key');
    for (let i = 0; i < 100; i++) {
      if (flows.status(owner, flowId).state === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(flows.status(owner, flowId).state, 'failed');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(unhandled, []);
  } finally {
    flows.close();
    process.off('unhandledRejection', onUnhandled);
  }
});
