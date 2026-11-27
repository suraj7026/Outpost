import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { InMemoryCredentialStore, type Credential } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager, VERSION } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { credentialStore } from './credential-store.js';
import { CompatibleProvider, ModelRef, managementError } from './contracts.js';
import { registerOllamaCloud } from './ollama-cloud.js';
import { refreshSubscriptionModels } from './subscription-models.js';
import { OllamaAccessVerifier, refreshOllamaModels } from './ollama-access.js';
import { registerModelAccess, type AccessVerifiers } from './model-access.js';

const object = z.record(z.string(), z.json());
export const MAX_PROFILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LOCK_STALE_MS = 30_000;
const lockOwnerSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.number().finite(),
  token: z.string().optional(),
});

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class PiProfile {
  readonly directory: string;
  readonly version = VERSION;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly ollamaAccess = new OllamaAccessVerifier();
  constructor(
    directory: string,
    readonly releaseId = 'unmanaged',
    private accessVerifiers: AccessVerifiers = new Map(),
    private lockStaleMs = DEFAULT_LOCK_STALE_MS,
  ) {
    if (!isAbsolute(directory)) throw managementError('absolute_pi_profile_required');
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (lstatSync(this.directory).isSymbolicLink()) throw managementError('pi_profile_symlink_denied');
  }
  private readBoundedFile(path: string, maxBytes: number): string | undefined {
    let fd: number | undefined;
    try {
      if (lstatSync(path).isSymbolicLink()) throw managementError('pi_profile_regular_file_required');
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      fd = openSync(path, flags);
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw managementError('pi_profile_regular_file_required');
      if (stat.size > maxBytes) throw managementError('pi_configuration_too_large');
      const buffer = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const bytesRead = readSync(fd, buffer, offset, stat.size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset >= maxBytes) {
        const probe = Buffer.allocUnsafe(1);
        if (readSync(fd, probe, 0, 1, offset) > 0) throw managementError('pi_configuration_too_large');
      }
      const data = buffer.subarray(0, offset).toString('utf8');
      if (Buffer.byteLength(data) > maxBytes) throw managementError('pi_configuration_too_large');
      return data;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      if (code === 'ELOOP') throw managementError('pi_profile_regular_file_required');
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  private read(name: string): string {
    return this.readBoundedFile(join(this.directory, name), MAX_PROFILE_BYTES) ?? '{}';
  }
  private fsyncPath(path: string) {
    let fd: number | undefined;
    try {
      try { fd = openSync(path, constants.O_RDWR); }
      catch { fd = openSync(path, constants.O_RDONLY); }
      fsyncSync(fd);
    } catch {
      // Best-effort durability flush when filesystem denies fsync on fd.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  private writeStagingSync(staging: string, content: string) {
    let fd: number | undefined;
    try {
      fd = openSync(staging, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  private writeAtomicSync(target: string, content: string, prefix: string) {
    const staging = join(this.directory, `${prefix}-${randomUUID()}.tmp`);
    try {
      this.writeStagingSync(staging, content);
      renameSync(staging, target);
    } finally {
      rmSync(staging, { force: true });
    }
  }
  generation(): string {
    // Never derive a public revision from credentials or credential-command output.
    return createHash('sha256').update(this.version).update(this.releaseId).update(this.read('settings.json')).update(this.read('models.json')).digest('hex');
  }
  get maintenance() { return existsSync(join(this.directory, '.outpost-maintenance.json')); }
  holdMaintenance(owner: string, operationId: string) {
    const path = join(this.directory, '.outpost-maintenance.json');
    const existing = this.readBoundedFile(path, MAX_PROFILE_BYTES);
    if (existing !== undefined) {
      const previous = JSON.parse(existing) as { owner?: unknown; operationId?: unknown };
      if (previous.owner !== owner || previous.operationId !== operationId) throw managementError('maintenance_already_active');
      return;
    }
    this.writeAtomicSync(path, JSON.stringify({ owner, operationId }), '.outpost-maintenance');
  }
  releaseMaintenance(owner: string, operationId: string) {
    const path = join(this.directory, '.outpost-maintenance.json');
    const existing = this.readBoundedFile(path, MAX_PROFILE_BYTES);
    if (existing === undefined) return;
    const previous = JSON.parse(existing) as { owner?: unknown; operationId?: unknown };
    if (previous.owner !== owner || previous.operationId !== operationId) throw managementError('maintenance_owner_mismatch');
    rmSync(path, { force: true });
  }
  settings() {
    return SettingsManager.create(this.directory, this.directory, { projectTrusted: false });
  }
  installationId(): string {
    const path = join(this.directory, '.outpost-installation-id');
    if (!this.readInstallationId(path)) {
      try { writeFileSync(path, randomUUID(), { mode: 0o600, flag: 'wx' }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    return z.uuid().parse(this.readInstallationId(path));
  }
  private readInstallationId(path: string) {
    return this.readBoundedFile(path, 256);
  }
  async saveCredential(provider: string, credential: Credential, expected: string, signal: AbortSignal) {
    await this.mutate(expected, async () => {
      signal.throwIfAborted();
      const runtime = await this.runtime();
      const definition = runtime.getProvider(provider);
      if (!definition) throw managementError('provider_unavailable');
      const check = () => { signal.throwIfAborted(); if (this.generation() !== expected) throw managementError('pi_configuration_changed'); };
      // Use the public Pi credential persistence API, retaining its cross-process file lock.
      // Provider interaction has already completed; this login only commits the approved value.
      runtime.registerNativeProvider({ ...definition, auth: credential.type === 'oauth'
        ? { ...definition.auth, oauth: { ...definition.auth.oauth!, login: async () => { check(); return credential; } } }
        : { ...definition.auth, apiKey: { ...definition.auth.apiKey!, login: async () => { check(); return credential; } } } });
      await runtime.login(provider, credential.type, { signal, prompt: async () => { throw managementError('unexpected_commit_prompt'); }, notify: () => {} });
    });
  }
  async runtime(metadataOnly = false) {
    const runtime = await ModelRuntime.create({ ...(metadataOnly ? { credentials: new InMemoryCredentialStore() } : { authPath: join(this.directory, 'auth.json') }),
      modelsPath: join(this.directory, 'models.json'), modelsStorePath: join(this.directory, 'models-store.json'),
      allowModelNetwork: false, refreshOnCreate: false });
    if (runtime.getError()) throw managementError('pi_provider_configuration_invalid');
    await registerOllamaCloud(runtime);
    if (!metadataOnly) await registerModelAccess(runtime, this.accessVerifiers, this.ollamaAccess);
    if (runtime.getError()) throw managementError('pi_provider_configuration_invalid');
    return runtime;
  }
  private inspectStaleLock(lockDir: string): { stale: true; pid: number | null; startedAt: number } | { stale: false } {
    try {
      const stat = statSync(lockDir);
      const ownerPath = join(lockDir, 'owner.json');
      const raw = this.readBoundedFile(ownerPath, 4096);
      if (raw !== undefined) {
        const parsed = lockOwnerSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          const age = Date.now() - parsed.data.startedAt;
          if (age >= this.lockStaleMs && !isPidAlive(parsed.data.pid)) {
            return { stale: true, pid: parsed.data.pid, startedAt: parsed.data.startedAt };
          }
          return { stale: false };
        }
      }
      if (Date.now() - stat.mtimeMs >= this.lockStaleMs) {
        return { stale: true, pid: null, startedAt: stat.mtimeMs };
      }
      return { stale: false };
    } catch {
      return { stale: false };
    }
  }
  private writeLockOwner(lockDir: string, token: string) {
    const ownerPath = join(lockDir, 'owner.json');
    const staging = join(lockDir, `.owner-${token}.tmp`);
    try {
      this.writeStagingSync(staging, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      renameSync(staging, ownerPath);
    } finally {
      rmSync(staging, { force: true });
    }
  }
  private acquireConfigLock(): () => void {
    const lock = join(this.directory, '.outpost-configuration-lock');
    const token = randomUUID();
    const release = () => {
      try {
        const raw = this.readBoundedFile(join(lock, 'owner.json'), 4096);
        if (raw !== undefined) {
          const parsed = lockOwnerSchema.safeParse(JSON.parse(raw));
          if (parsed.success && parsed.data.token && parsed.data.token !== token) return;
        }
      } catch { /* proceed with cleanup if owner file unreadable */ }
      rmSync(lock, { recursive: true, force: true });
    };
    try {
      mkdirSync(lock, { mode: 0o700 });
      this.writeLockOwner(lock, token);
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw managementError('pi_configuration_busy');
    }
    if (!this.inspectStaleLock(lock).stale) throw managementError('pi_configuration_busy');
    const reclaimGuard = join(this.directory, '.outpost-configuration-lock.reclaim');
    try {
      mkdirSync(reclaimGuard, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        try {
          if (Date.now() - statSync(reclaimGuard).mtimeMs >= this.lockStaleMs) {
            const abandoned = join(this.directory, `.outpost-configuration-lock.reclaim-stale-${randomUUID()}`);
            renameSync(reclaimGuard, abandoned);
            rmSync(abandoned, { recursive: true, force: true });
            mkdirSync(reclaimGuard, { mode: 0o700 });
          } else {
            throw managementError('pi_configuration_busy');
          }
        } catch {
          throw managementError('pi_configuration_busy');
        }
      } else {
        throw managementError('pi_configuration_busy');
      }
    }
    try {
      const stale = this.inspectStaleLock(lock);
      if (!stale.stale) throw managementError('pi_configuration_busy');
      const quarantined = join(this.directory, `.outpost-configuration-lock.stale-${randomUUID()}`);
      try {
        renameSync(lock, quarantined);
      } catch {
        throw managementError('pi_configuration_busy');
      }
      rmSync(quarantined, { recursive: true, force: true });
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'pi_profile_stale_lock_reclaimed',
        directory: this.directory,
        stalePid: stale.pid,
        startedAt: stale.startedAt,
      }));
      try {
        mkdirSync(lock, { mode: 0o700 });
        this.writeLockOwner(lock, token);
        return release;
      } catch {
        throw managementError('pi_configuration_busy');
      }
    } finally {
      rmSync(reclaimGuard, { recursive: true, force: true });
    }
  }
  private async mutate<T>(expected: string, operation: () => Promise<T>): Promise<T> {
    const result = this.writes.catch(() => {}).then(async () => {
      const release = this.acquireConfigLock();
      try {
        if (this.generation() !== expected) throw managementError('pi_configuration_changed');
        return await operation();
      } finally { release(); }
    });
    this.writes = result;
    return result;
  }
  async configure(input: unknown, expected: string) {
    const configuration = CompatibleProvider.parse(input);
    if (['ollama-cloud', 'outpost-ollama'].includes(configuration.providerId)) throw managementError('managed_provider_configuration');
    return this.mutate(expected, async () => {
      const original = this.read('models.json');
      const config = object.parse(JSON.parse(original));
      const providers = object.parse(config.providers ?? {});
      const previous = object.parse(providers[configuration.providerId] ?? {});
      providers[configuration.providerId] = { ...previous, baseUrl: configuration.baseUrl,
        api: configuration.api, models: configuration.models };
      const candidate = JSON.stringify({ ...config, providers }, null, 2) + '\n';
      const staging = join(this.directory, `.models-${randomUUID()}.json`);
      try {
        writeFileSync(staging, candidate, { mode: 0o600, flag: 'wx' });
        const runtime = await ModelRuntime.create({ authPath: join(this.directory, 'auth.json'), modelsPath: staging,
          allowModelNetwork: false, refreshOnCreate: false });
        if (runtime.getError() || !runtime.getProvider(configuration.providerId)) throw managementError('pi_provider_configuration_invalid');
        if (this.generation() !== expected || this.read('models.json') !== original) throw managementError('pi_configuration_changed');
        renameSync(staging, join(this.directory, 'models.json'));
        return { generation: this.generation() };
      } finally { rmSync(staging, { force: true }); }
    });
  }
  async migrateLegacyOllama(input: unknown, defaultModel: string) {
    const configuration = CompatibleProvider.parse(input);
    if (configuration.providerId !== 'outpost-ollama' || !configuration.models.some(model => model.id === defaultModel)) throw managementError('legacy_migration_invalid');
    await this.mutate(this.generation(), async () => {
      const config = object.parse(JSON.parse(this.read('models.json')));
      const providers = object.parse(config.providers ?? {});
      if (providers['outpost-ollama']) {
        const existing = object.parse(providers['outpost-ollama']);
        if (existing.baseUrl !== configuration.baseUrl || existing.api !== configuration.api) throw managementError('legacy_provider_conflict');
        const models = z.array(z.object({ id: z.string() }).passthrough()).parse(existing.models);
        if (configuration.models.some(model => !models.some(saved => saved.id === model.id))) throw managementError('legacy_models_conflict');
        return;
      }
      // This is the same nonsecret sentinel used by the legacy local Ollama adapter.
      // No account credential is copied or overwritten by migration.
      providers['outpost-ollama'] = { baseUrl: configuration.baseUrl, api: configuration.api, apiKey: 'ollama', models: configuration.models };
      const staging = join(this.directory, `.models-${randomUUID()}.json`);
      try {
        writeFileSync(staging, JSON.stringify({ ...config, providers }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        const runtime = await ModelRuntime.create({ modelsPath: staging, authPath: join(this.directory,'auth.json'), allowModelNetwork: false, refreshOnCreate: false });
        if (runtime.getError() || !runtime.getModel('outpost-ollama', defaultModel)) throw managementError('legacy_migration_invalid');
        renameSync(staging, join(this.directory,'models.json'));
      } finally { rmSync(staging, { force: true }); }
    });
    const settings = this.settings();
    if (settings.drainErrors().length) throw managementError('pi_settings_invalid');
    if (!settings.getDefaultModel() && !settings.getDefaultProvider()) await this.setDefault({ providerId: 'outpost-ollama', modelId: defaultModel }, this.generation());
    return { generation: this.generation() };
  }
  async retireLegacyOllama(expected: string) {
    return this.mutate(expected, async () => {
      const config = object.parse(JSON.parse(this.read('models.json')));
      const providers = object.parse(config.providers ?? {});
      if (providers['ollama-cloud']) throw managementError('ollama_cloud_configuration_conflict');
      if (providers['outpost-ollama']) {
        delete providers['outpost-ollama'];
        const staging = join(this.directory, `.models-${randomUUID()}.json`);
        try {
          writeFileSync(staging, JSON.stringify({ ...config, providers }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
          renameSync(staging, join(this.directory, 'models.json'));
        } finally { rmSync(staging, { force: true }); }
      }
      const original = this.read('settings.json');
      const settings = object.parse(JSON.parse(original));
      if (settings.defaultProvider === 'outpost-ollama') {
        delete settings.defaultProvider; delete settings.defaultModel;
        const staging = join(this.directory, `.settings-${randomUUID()}.json`);
        try {
          writeFileSync(staging, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
          if (this.read('settings.json') !== original) throw managementError('pi_configuration_changed');
          renameSync(staging, join(this.directory, 'settings.json'));
        } finally { rmSync(staging, { force: true }); }
      }
      // Old credentials and task/session records are deliberately not rewritten or reused for cloud.
      return { generation: this.generation() };
    });
  }
  transferProviderIds(): string[] {
    const config = object.parse(JSON.parse(this.read('models.json')));
    return Object.keys(object.parse(config.providers ?? {}));
  }
  transferConfiguration(providerId: string): Record<string, unknown> | null {
    const config = object.parse(JSON.parse(this.read('models.json')));
    const providers = object.parse(config.providers ?? {});
    if (!providers[providerId]) return null;
    const value = object.parse(providers[providerId]);
    if (Object.keys(value).some(key => !['baseUrl', 'api', 'models'].includes(key))) throw managementError('transfer_advanced_configuration_unsupported');
    return CompatibleProvider.parse({ providerId, ...value, allowInsecureHttp: String(value.baseUrl).startsWith('http:') });
  }
  async importCredential(providerId: string, key: string, configuration: Record<string, unknown> | null,
    expected: string, unchanged: (credential: import('@earendil-works/pi-ai').Credential | undefined) => boolean) {
    return this.mutate(expected, async () => {
      const runtime = await this.runtime(true);
      const definition = runtime.getProvider(providerId);
      if (!configuration && !definition?.auth.apiKey) throw managementError('provider_unavailable');
      const source = configuration ? CompatibleProvider.parse(configuration) : null;
      if (source && (source.providerId !== providerId || ['ollama-cloud', 'outpost-ollama'].includes(providerId))) throw managementError('transfer_provider_invalid');
      this.transferConfiguration(providerId); // Reject advanced destination expressions/headers, not just source ones.
      const original = this.read('models.json');
      const config = object.parse(JSON.parse(original)), providers = object.parse(config.providers ?? {});
      if (source) providers[providerId] = { baseUrl: source.baseUrl, api: source.api, models: source.models };
      else if (providers[providerId]) throw managementError('transfer_endpoint_conflict');
      const staging = join(this.directory, `.models-${randomUUID()}.json`);
      const store = await credentialStore(this.directory);
      let previousCredential: Credential | undefined;
      try {
        if (source) {
          this.writeStagingSync(staging, JSON.stringify({ ...config, providers }, null, 2) + '\n');
        }
        // Commit auth.json first under AuthStorage's cross-process lock, then flush to disk.
        await store.modify(providerId, async current => {
          if (!unchanged(current) || this.generation() !== expected || this.read('models.json') !== original) {
            throw managementError('transfer_destination_changed');
          }
          previousCredential = current ? structuredClone(current) : undefined;
          return { type: 'api_key', key };
        }, { signal: AbortSignal.timeout(8000) });
        this.fsyncPath(join(this.directory, 'auth.json'));
        if (source) {
          try {
            if (this.generation() !== expected || this.read('models.json') !== original) {
              throw managementError('transfer_destination_changed');
            }
            renameSync(staging, join(this.directory, 'models.json'));
          } catch (modelsError) {
            try {
              if (previousCredential !== undefined) {
                await store.modify(providerId, async () => previousCredential, { signal: AbortSignal.timeout(8000) });
              } else {
                await store.delete(providerId, { signal: AbortSignal.timeout(8000) });
              }
              this.fsyncPath(join(this.directory, 'auth.json'));
            } catch {
              // Best-effort rollback if auth.json cannot be reverted.
            }
            throw modelsError;
          }
        }
      } finally { rmSync(staging, { force: true }); }
      return this.generation();
    });
  }
  async setDefault(input: unknown, expected: string) {
    const model = ModelRef.parse(input);
    return this.mutate(expected, async () => {
      const runtime = await this.runtime();
      if (model.providerId === 'openai') await refreshSubscriptionModels(runtime);
      if (model.providerId === 'ollama-cloud') await refreshOllamaModels(runtime);
      if (!(await runtime.getAvailable()).some(value => value.provider === model.providerId && value.id === model.modelId))
        throw managementError('model_not_available');
      if (this.generation() !== expected) throw managementError('pi_configuration_changed');
      const settings = this.settings();
      if (settings.drainErrors().length) throw managementError('pi_settings_invalid');
      settings.setDefaultModelAndProvider(model.providerId, model.modelId);
      await settings.flush();
      if (settings.drainErrors().length) throw managementError('pi_settings_write_failed');
      return { generation: this.generation() };
    });
  }
}
