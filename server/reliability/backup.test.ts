import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../core/ledger.js';
import { Artifacts } from '../artifacts/files.js';
import { Coordinator } from '../gateway/coordinator.js';
import { id } from '../core/contracts.js';
import { createBackup, restoreBackup } from './backup.js';

test('encrypted offline backup restores ledger, artifacts and revoked authority with separate key',async () => {
  const root = mkdtempSync(join(tmpdir(),'outpost-restore-')), db = new Ledger(join(root,'ledger.sqlite')), artifacts = new Artifacts(db,join(root,'artifacts')), key = randomBytes(32);
  try {
    db.put('task','task',0,{ goal: 'private fixture' }); db.put('device','phone',0,{ revoked: true });
    const output = artifacts.publish('task','evidence.txt','text/plain',Buffer.from('verified source'));
    const archive = join(root,'offline.enc'); await createBackup(db,artifacts,key,archive);
    assert.ok(!readFileSync(archive).includes(Buffer.from('private fixture')));
    assert.throws(() => restoreBackup(archive,randomBytes(32),join(root,'wrong')));
    restoreBackup(archive,key,join(root,'replacement'));
    const restored = new Ledger(join(root,'replacement','ledger.sqlite'));
    assert.equal(restored.need('device','phone').data.revoked,true);
    assert.equal(new Artifacts(restored,join(root,'replacement','artifacts')).read(output.id).toString(),'verified source');
    const coordinator = new Coordinator(restored,join(root,'replacement'));
    assert.equal(coordinator.dispatchEnabled,false);
    restored.enqueue('action.dispatch',{ actionId: 'must-not-dispatch' },'held');
    await coordinator.drain();
    assert.equal(restored.db.prepare("SELECT state FROM outbox WHERE id='held'").get()?.state,'pending');
    const resume = { protocolVersion: 1,commandId: id(),idempotencyKey: id(),deviceId: id(),issuedAt: Date.now(),type: 'recovery.resume',aggregateId: 'server',expectedRevision: 1,payload: {} };
    assert.throws(() => coordinator.command(resume),/recovery_acknowledgment_required/);
    coordinator.command({ ...resume,payload: { acknowledged: true } });
    assert.equal(coordinator.dispatchEnabled,true);
    restored.close();
    assert.throws(() => restoreBackup(archive,key,join(root,'replacement')));
  } finally { db.close(); rmSync(root,{ recursive: true,force: true }); }
});

test('backup captures live WAL rows, rejects >200 MiB archives before read, rejects duplicate artifact IDs, and keeps destination clean on failed restore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'outpost-backup-hardening-'));
  const db = new Ledger(join(root, 'ledger.sqlite'));
  const artifacts = new Artifacts(db, join(root, 'artifacts'));
  const key = randomBytes(32);
  try {
    // 1) Write multiple WAL-mode rows without manual checkpoint; backup must contain every single row cleanly.
    for (let i = 0; i < 20; i++) db.put('task', `wal-task-${i}`, 0, { index: i });
    const published = artifacts.publish('wal-task-0', 'report.txt', 'text/plain', Buffer.from('wal-artifact'));
    const archive = join(root, 'wal-safe.enc');
    await createBackup(db, artifacts, key, archive);

    const restoredDir = join(root, 'restored');
    restoreBackup(archive, key, restoredDir);
    const restoredDb = new Ledger(join(restoredDir, 'ledger.sqlite'));
    try {
      for (let i = 0; i < 20; i++) assert.equal(restoredDb.need('task', `wal-task-${i}`).data.index, i);
    } finally { restoredDb.close(); }

    // 2) Reject >200 MiB archive via fstat BEFORE reading into memory (sparse file).
    const huge = join(root, 'huge.enc');
    const fd = openSync(huge, 'w', 0o600);
    ftruncateSync(fd, 200 * 1024 * 1024 + 1);
    closeSync(fd);
    assert.throws(() => restoreBackup(huge, key, join(root, 'huge-dest')), /invalid_backup/);
    assert.equal(existsSync(join(root, 'huge-dest')), false);

    // 3) Helper to decrypt/re-encrypt archive for tampering tests.
    const raw = readFileSync(archive);
    const dec = createDecipheriv('aes-256-gcm', key, raw.subarray(8, 20));
    dec.setAAD(Buffer.from('outpost-backup-v1'));
    dec.setAuthTag(raw.subarray(20, 36));
    const parsed = JSON.parse(Buffer.concat([dec.update(raw.subarray(36)), dec.final()]).toString('utf8')) as {
      version: 1; createdAt: string; ledger: string; ledgerHash: string;
      artifacts: { id: string; hash: string; bytes: string }[];
    };
    const seal = (obj: unknown, outPath: string) => {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from('outpost-backup-v1'));
      const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj))), cipher.final()]);
      writeFileSync(outPath, Buffer.concat([Buffer.from('OUTPOST1'), iv, cipher.getAuthTag(), enc]));
    };

    // Reject duplicate artifact IDs without touching destination.
    const dupPath = join(root, 'dup.enc');
    seal({ ...parsed, artifacts: [parsed.artifacts[0]!, { ...parsed.artifacts[0]!, id: published.id.toUpperCase() }] }, dupPath);
    const dupDest = join(root, 'dup-dest');
    assert.throws(() => restoreBackup(dupPath, key, dupDest), /duplicate_backup_artifact/);
    assert.equal(existsSync(dupDest), false);

    // Mid-restore integrity failure (corrupt SQLite bytes) leaves destination untouched.
    const badSqlBytes = Buffer.from('not-a-valid-sqlite-database');
    const corruptSqlPath = join(root, 'corrupt-sql.enc');
    seal({
      ...parsed,
      ledger: badSqlBytes.toString('base64'),
      ledgerHash: createHash('sha256').update(badSqlBytes).digest('hex'),
    }, corruptSqlPath);
    const corruptDest = join(root, 'corrupt-dest');
    assert.throws(() => restoreBackup(corruptSqlPath, key, corruptDest));
    assert.equal(existsSync(corruptDest), false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
