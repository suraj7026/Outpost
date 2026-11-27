import { backup, DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { Ledger } from '../core/ledger.js';
import { Artifacts } from '../artifacts/files.js';
import { requireThat } from '../core/contracts.js';

const MAX_BACKUP_PAYLOAD_BYTES = 128 * 1024 * 1024;
const MAX_RESTORE_ARCHIVE_BYTES = 200 * 1024 * 1024;

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const Archive = z.strictObject({
  version: z.literal(1),
  createdAt: z.string(),
  ledger: z.string(),
  ledgerHash: z.string(),
  artifacts: z.array(z.strictObject({ id: z.uuid(), hash: z.string(), bytes: z.string() })),
});

function writeAtomicExclusive(destination: string, data: Buffer) {
  const dir = dirname(destination);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${basename(destination)}.tmp-${randomUUID()}`);
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(tempPath, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    linkSync(tempPath, destination);
  } finally {
    rmSync(tempPath, { force: true });
  }
  try {
    const dirFd = openSync(dir, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch { /* Best-effort directory fsync on platforms that disallow opening directories. */ }
}

export async function createBackup(db: Ledger, artifacts: Artifacts, key: Buffer, destination: string) {
  requireThat(key.length === 32, 'invalid_backup_key');
  requireThat(!existsSync(destination), 'backup_destination_exists');
  const temp = mkdtempSync(join(tmpdir(), 'outpost-backup-'));
  try {
    const snapshot = join(temp, 'snapshot.sqlite');
    await backup(db.db, snapshot);
    // Checkpoint and switch snapshot out of WAL mode, verify integrity, read artifact IDs, and close BEFORE reading raw bytes.
    let artifactIds: string[];
    const frozen = new DatabaseSync(snapshot);
    try {
      frozen.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
      const integrity = frozen.prepare('PRAGMA integrity_check').all();
      requireThat(integrity.length === 1 && integrity[0]?.integrity_check === 'ok', 'backup_integrity_failed');
      artifactIds = frozen.prepare("SELECT id FROM records WHERE kind='artifact' ORDER BY updated_at DESC, id").all().map(row => String(row.id));
    } finally {
      frozen.close();
    }
    const data = readFileSync(snapshot);
    let total = data.length;
    requireThat(total <= MAX_BACKUP_PAYLOAD_BYTES, 'backup_capacity_exceeded');
    const files = artifactIds.map(artifactId => {
      const bytes = artifacts.read(artifactId);
      total += bytes.length;
      requireThat(total <= MAX_BACKUP_PAYLOAD_BYTES, 'backup_capacity_exceeded');
      return { id: artifactId, hash: sha(bytes), bytes: bytes.toString('base64') };
    });
    const archive = Buffer.from(JSON.stringify({ version: 1, createdAt: new Date().toISOString(), ledger: data.toString('base64'), ledgerHash: sha(data), artifacts: files }));
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('outpost-backup-v1'));
    const encrypted = Buffer.concat([cipher.update(archive), cipher.final()]);
    const output = Buffer.concat([Buffer.from('OUTPOST1'), iv, cipher.getAuthTag(), encrypted]);
    writeAtomicExclusive(destination, output);
    return { path: destination, hash: sha(output), artifactCount: files.length, verifiedRestore: false };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function restoreBackup(source: string, key: Buffer, destination: string) {
  requireThat(key.length === 32, 'invalid_backup_key');
  const resolvedDest = resolve(destination);
  const destExisted = existsSync(resolvedDest);
  requireThat(!destExisted || readdirSync(resolvedDest).length === 0, 'restore_destination_not_empty');
  // Validate file size via fstat on open fd BEFORE reading into memory.
  const fd = openSync(source, 'r');
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.size <= MAX_RESTORE_ARCHIVE_BYTES && stat.size >= 36, 'invalid_backup');
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  requireThat(bytes.length <= MAX_RESTORE_ARCHIVE_BYTES && bytes.subarray(0, 8).toString() === 'OUTPOST1', 'invalid_backup');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(8, 20));
  decipher.setAAD(Buffer.from('outpost-backup-v1'));
  decipher.setAuthTag(bytes.subarray(20, 36));
  const archive = Archive.parse(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(36)), decipher.final()]).toString('utf8')));
  const ledger = Buffer.from(archive.ledger, 'base64');
  requireThat(sha(ledger) === archive.ledgerHash, 'backup_ledger_corrupt');
  const seenArtifacts = new Set<string>();
  const decodedArtifacts: { id: string; bytes: Buffer }[] = [];
  for (const file of archive.artifacts) {
    const normalizedId = file.id.toLowerCase();
    requireThat(!seenArtifacts.has(normalizedId), 'duplicate_backup_artifact');
    seenArtifacts.add(normalizedId);
    const decoded = Buffer.from(file.bytes, 'base64');
    requireThat(sha(decoded) === file.hash, 'backup_artifact_corrupt');
    decodedArtifacts.push({ id: file.id, bytes: decoded });
  }
  const parentDir = dirname(resolvedDest);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const staging = join(parentDir, `.${basename(resolvedDest)}.restore-${randomUUID()}`);
  try {
    mkdirSync(join(staging, 'artifacts'), { recursive: true, mode: 0o700 });
    const stagedDbPath = join(staging, 'ledger.sqlite');
    writeFileSync(stagedDbPath, ledger, { flag: 'wx', mode: 0o600 });
    for (const file of decodedArtifacts) {
      writeFileSync(join(staging, 'artifacts', `${file.id}.blob`), file.bytes, { flag: 'wx', mode: 0o600 });
    }
    const verify = new DatabaseSync(stagedDbPath);
    try {
      const integrity = verify.prepare('PRAGMA integrity_check').all();
      requireThat(integrity.length === 1 && integrity[0]?.integrity_check === 'ok', 'restore_integrity_failed');
    } finally {
      verify.close();
    }
    const restored = new Ledger(stagedDbPath);
    try {
      const prior = restored.get('recovery', 'server');
      restored.put('recovery', 'server', prior?.revision ?? 0, {
        dispatchEnabled: false,
        reason: 'Restored from backup. Review device authority, pending work and external effects before enabling dispatch.',
        restoredAt: new Date().toISOString(),
      });
      restored.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    } finally {
      restored.close();
    }
    if (destExisted) {
      requireThat(readdirSync(resolvedDest).length === 0, 'restore_destination_not_empty');
      rmdirSync(resolvedDest);
    }
    renameSync(staging, resolvedDest);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { artifactCount: archive.artifacts.length, createdAt: archive.createdAt, dispatchEnabled: false };
}
