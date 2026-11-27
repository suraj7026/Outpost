import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { Fault } from '../core/contracts.js';

export const DEFAULT_UPDATE_DIR = '/var/lib/outpost-native/update';
export const DEFAULT_UPDATER_SOCKET = '/run/outpost-updater/control.sock';
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;

export interface ServerUpdaterOptions {
  updateDir?: string;
  socketPath?: string;
  currentRelease?: () => string | null;
  maxUploadBytes?: number;
  uploadTimeoutMs?: number;
}

export interface UpdateStatusPayload {
  schema: 2;
  updaterReady: boolean;
  currentRelease: string | null;
  previousRelease: string | null;
  state: string;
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

export function triggerUpdaterSocket(socketPath: string, action: 'apply' | 'rollback', timeoutMs = 10_000): Promise<{ ok: boolean; started?: boolean; error?: string }> {
  return new Promise((resolve, reject) => {
    if (!existsSync(socketPath)) {
      reject(new Fault('updater_not_installed', 'Server v2 updater socket is not installed. Run scripts/migrate-server-updater.mjs once on this server.', 503));
      return;
    }
    const client = createConnection(socketPath);
    let settled = false;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Fault('updater_timeout', 'Timed out waiting for server updater socket', 504));
    }, timeoutMs);

    client.on('connect', () => {
      client.write(JSON.stringify({ action }) + '\n');
      client.end();
    });
    client.on('data', chunk => { chunks.push(Buffer.from(chunk)); });
    client.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Fault('updater_unavailable', `Server updater socket failed: ${err.message}`, 503));
    });
    client.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      try {
        const parsed = JSON.parse(raw) as { ok?: boolean; started?: boolean; error?: string };
        resolve({ ok: Boolean(parsed.ok), ...(parsed.started !== undefined ? { started: parsed.started } : {}), ...(parsed.error ? { error: parsed.error } : {}) });
      } catch {
        reject(new Fault('updater_bad_reply', raw ? `Unexpected updater reply: ${raw.slice(0, 200)}` : 'Empty reply from updater socket', 502));
      }
    });
  });
}

export class ServerUpdater {
  readonly updateDir: string;
  readonly incomingDir: string;
  readonly socketPath: string;
  private readonly getCurrentRelease: () => string | null;
  private readonly maxUploadBytes: number;
  private readonly uploadTimeoutMs: number;
  private staging = false;

  constructor(options: ServerUpdaterOptions = {}) {
    this.updateDir = options.updateDir ?? process.env.OUTPOST_UPDATE_DIR ?? DEFAULT_UPDATE_DIR;
    this.incomingDir = join(this.updateDir, 'incoming');
    this.socketPath = options.socketPath ?? process.env.OUTPOST_UPDATER_SOCKET ?? DEFAULT_UPDATER_SOCKET;
    this.getCurrentRelease = options.currentRelease ?? (() => null);
    this.maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  }

  isReady(): boolean {
    return existsSync(this.socketPath);
  }

  status(): UpdateStatusPayload {
    const ready = this.isReady();
    const statusFile = join(this.updateDir, 'status.json');
    let stored: Record<string, unknown> | null = null;
    if (existsSync(statusFile)) {
      try {
        stored = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, unknown>;
      } catch {
        stored = null;
      }
    }
    const str = (key: string): string | null => (typeof stored?.[key] === 'string' ? (stored[key] as string) : null);
    const num = (key: string): number | null => (typeof stored?.[key] === 'number' ? (stored[key] as number) : null);
    const releases = Array.isArray(stored?.releases)
      ? stored.releases.filter((v): v is string => typeof v === 'string')
      : [];

    return {
      schema: 2,
      updaterReady: ready,
      currentRelease: this.getCurrentRelease() ?? str('currentRelease'),
      previousRelease: str('previousRelease'),
      state: str('state') ?? 'idle',
      stage: str('stage') ?? (ready ? 'Ready' : 'Server needs one-time v2 updater migration'),
      operationId: str('operationId'),
      targetRelease: str('targetRelease'),
      startedAt: num('startedAt'),
      updatedAt: num('updatedAt'),
      finishedAt: num('finishedAt'),
      error: str('error'),
      logTail: str('logTail'),
      releases,
    };
  }

  async stageAndApply(req: IncomingMessage, expectedSha256: string, manifestBytes: Buffer): Promise<{ ok: true; started: true; releaseId: string }> {
    if (!this.isReady()) {
      throw new Fault('updater_not_installed', 'Server v2 updater is not installed yet. Run scripts/migrate-server-updater.mjs once on this server.', 503);
    }
    if (this.staging || this.status().state === 'running') {
      throw new Fault('update_in_progress', 'An update is already running on this server', 409);
    }
    if (!SHA256_RE.test(expectedSha256)) {
      throw new Fault('invalid_sha256', 'Expected 64-character hex sha256 header', 400);
    }
    if (manifestBytes.length === 0 || manifestBytes.length > MAX_MANIFEST_BYTES) {
      throw new Fault('invalid_manifest', 'Release metadata JSON size out of bounds', 400);
    }
    let metadata: Record<string, unknown>;
    try {
      metadata = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new Fault('invalid_manifest', 'Malformed release metadata JSON', 400);
    }
    const releaseId = typeof metadata.id === 'string' ? metadata.id : '';
    if (!/^host-[a-f0-9]{20}$/.test(releaseId)) {
      throw new Fault('invalid_release_id', 'Invalid release id in metadata', 400);
    }

    this.staging = true;
    const token = randomUUID();
    const partTar = join(this.incomingDir, `incoming.${token}.tar.gz.part`);
    const tempJson = join(this.incomingDir, `incoming.${token}.json.part`);
    const finalTar = join(this.incomingDir, 'incoming.tar.gz');
    const finalJson = join(this.incomingDir, 'incoming.json');
    let committedIncoming = false;

    try {
      if (!existsSync(this.incomingDir)) {
        mkdirSync(this.incomingDir, { recursive: true, mode: 0o750 });
      }
      const hasher = createHash('sha256');
      let totalBytes = 0;
      const maxUploadBytes = this.maxUploadBytes;
      const uploadTimeoutMs = this.uploadTimeoutMs;
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(partTar, { flags: 'wx', mode: 0o600 });
        let settled = false;
        let ended = false;
        let outClosed = false;
        out.once('close', () => { outClosed = true; });
        if (typeof req.setTimeout === 'function' && uploadTimeoutMs > 0) {
          req.setTimeout(uploadTimeoutMs);
        }

        const cleanupListeners = () => {
          req.off('data', onData);
          req.off('end', onEnd);
          req.off('error', onReqError);
          req.off('aborted', onAborted);
          req.off('close', onClose);
          req.off('timeout', onTimeout);
          out.off('error', onOutError);
          if (typeof req.setTimeout === 'function') {
            req.setTimeout(0);
          }
        };

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          const finishReject = () => reject(err);
          if (outClosed || out.destroyed) {
            finishReject();
            return;
          }
          out.once('close', finishReject);
          out.destroy();
        };

        const onOutError = (err: Error) => fail(err);
        const onReqError = (err: Error) => fail(err);
        const onTimeout = () => {
          req.pause();
          fail(new Fault('upload_timeout', 'Release upload timed out before completion', 408));
        };
        const onAborted = () => fail(new Fault('upload_aborted', 'Release upload was aborted before completion', 400));
        const onClose = () => {
          if (!ended && !req.complete) {
            fail(new Fault('upload_aborted', 'Release upload connection closed before completion', 400));
          }
        };
        const onData = (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > maxUploadBytes) {
            req.pause();
            fail(new Fault('payload_too_large', 'Release upload exceeds 256 MiB limit', 413));
            return;
          }
          hasher.update(chunk);
          if (!out.write(chunk)) {
            req.pause();
            out.once('drain', () => { if (!settled) req.resume(); });
          }
        };
        const onEnd = () => {
          if (settled) return;
          ended = true;
          out.once('close', () => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            resolve();
          });
          out.end();
        };

        out.on('error', onOutError);
        req.on('error', onReqError);
        req.on('timeout', onTimeout);
        req.on('aborted', onAborted);
        req.on('close', onClose);
        req.on('data', onData);
        req.on('end', onEnd);
      });

      if (totalBytes === 0) {
        throw new Fault('empty_upload', 'Release upload body is empty', 400);
      }
      const actualSha = hasher.digest('hex');
      if (actualSha !== expectedSha256) {
        throw new Fault('checksum_mismatch', `Uploaded tarball checksum mismatch (expected ${expectedSha256}, got ${actualSha})`, 400);
      }
      writeFileSync(tempJson, manifestBytes, { flag: 'wx', mode: 0o600 });
      renameSync(partTar, finalTar);
      try {
        renameSync(tempJson, finalJson);
      } catch (err) {
        rmSync(finalTar, { force: true });
        throw err;
      }
      committedIncoming = true;

      let reply: { ok: boolean; started?: boolean; error?: string };
      try {
        reply = await triggerUpdaterSocket(this.socketPath, 'apply');
      } catch (err) {
        rmSync(finalTar, { force: true });
        rmSync(finalJson, { force: true });
        throw err;
      }
      if (!reply.ok) {
        if (reply.error === 'update_in_progress') {
          throw new Fault('update_in_progress', 'An update is already running on this server', 409);
        }
        rmSync(finalTar, { force: true });
        rmSync(finalJson, { force: true });
        throw new Fault('updater_refused', reply.error ?? 'Server updater refused to start', 502);
      }
      return { ok: true, started: true, releaseId };
    } catch (error) {
      rmSync(partTar, { force: true });
      rmSync(tempJson, { force: true });
      if (!committedIncoming) {
        // Never remove an existing incoming pair from a pre-existing running update.
      }
      throw error;
    } finally {
      this.staging = false;
    }
  }

  async rollback(): Promise<{ ok: true; started: true }> {
    const reply = await triggerUpdaterSocket(this.socketPath, 'rollback');
    if (!reply.ok) {
      if (reply.error === 'update_in_progress') {
        throw new Fault('update_in_progress', 'An update or rollback is already running on this server', 409);
      }
      throw new Fault('rollback_refused', reply.error ?? 'Server updater refused rollback', 502);
    }
    return { ok: true, started: true };
  }
}

export function applyUploadSigningPayload(
  environmentId: string,
  deviceId: string,
  issuedAt: number,
  sha256: string,
  manifestBase64: string,
): Buffer {
  const manifestHash = createHash('sha256').update(manifestBase64, 'utf8').digest('hex');
  return Buffer.from(`update.apply\n${environmentId}\n${deviceId}\n${issuedAt}\n${sha256}\n${manifestHash}\n`, 'utf8');
}
