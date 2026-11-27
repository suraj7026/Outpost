import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Fault, canonical, digest, id, now, requireThat } from './contracts.js';
import type { ClientCommand, Data, Event, Json, RecordValue } from './contracts.js';

export interface CompactOptions {
  retainDoneOutboxMs?: number;
  retainEventsCount?: number;
  nowMs?: number;
}
export interface CompactResult {
  deletedOutbox: number;
  deletedEvents: number;
}
export interface LedgerChange {
  kind: string;
  id: string;
}
const DEFAULT_RETAIN_DONE_OUTBOX_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RETAIN_EVENTS_COUNT = 10_000;

export class Ledger {
  readonly db: DatabaseSync;
  private depth = 0;
  private pendingChanges: LedgerChange[] = [];
  private listeners = new Set<(changes: readonly LedgerChange[]) => void>();
  constructor(readonly path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), data TEXT NOT NULL CHECK(json_valid(data)), updated_at TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS records_kind_updated ON records(kind, updated_at DESC, id);
      CREATE TABLE IF NOT EXISTS events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, aggregate_id TEXT NOT NULL, revision INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_aggregate ON events(aggregate_id,cursor);
      CREATE TABLE IF NOT EXISTS commands(device_id TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(device_id,key));
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, topic TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','done','unknown')), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO migrations VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));`);
  }
  close() { this.db.close(); }
  onChange(listener: (changes: readonly LedgerChange[]) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  transaction<T>(fn: () => T): T {
    const level = this.depth;
    const mark = this.pendingChanges.length;
    this.db.exec(level === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT nested_${level}`);
    this.depth++;
    let committed: LedgerChange[] | undefined;
    try {
      const result = fn(); requireThat(!(result instanceof Promise), 'async_transaction');
      this.db.exec(level === 0 ? 'COMMIT' : `RELEASE nested_${level}`);
      if (level === 0 && this.pendingChanges.length > 0) {
        committed = this.pendingChanges;
        this.pendingChanges = [];
      }
      return result;
    } catch (error) {
      this.pendingChanges.length = mark;
      this.db.exec(level === 0 ? 'ROLLBACK' : `ROLLBACK TO nested_${level}; RELEASE nested_${level}`); throw error;
    } finally {
      this.depth--;
      if (committed) {
        for (const listener of [...this.listeners]) listener(committed);
      }
    }
  }
  get<T = Data>(kind: string, key: string): RecordValue<T> | undefined {
    const row = this.db.prepare('SELECT * FROM records WHERE kind=? AND id=?').get(kind, key);
    return row ? { kind, id: key, revision: Number(row.revision), data: JSON.parse(String(row.data)) as T, updatedAt: String(row.updated_at) } : undefined;
  }
  need<T = Data>(kind: string, key: string): RecordValue<T> {
    const record = this.get<T>(kind, key); requireThat(record, 'not_found', `${kind} not found`); return record;
  }
  list<T = Data>(kind: string): RecordValue<T>[] {
    return this.db.prepare('SELECT id, revision, data, updated_at FROM records WHERE kind=? ORDER BY updated_at DESC, id')
      .all(kind)
      .map(row => ({
        kind,
        id: String(row.id),
        revision: Number(row.revision),
        data: JSON.parse(String(row.data)) as T,
        updatedAt: String(row.updated_at),
      }));
  }
  put<T extends object>(kind: string, key: string, expected: number, data: T, eventType = `${kind}.changed`): RecordValue<T> {
    if (this.depth === 0) return this.transaction(() => this.put(kind,key,expected,data,eventType));
    const current = this.get(kind, key);
    requireThat((current?.revision ?? 0) === expected, 'stale_revision');
    const revision = expected + 1, updatedAt = now();
    this.db.prepare('INSERT INTO records VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET revision=excluded.revision,data=excluded.data,updated_at=excluded.updated_at').run(kind,key,revision,canonical(data),updatedAt);
    this.db.prepare('INSERT INTO events(id,aggregate_id,revision,type,payload,created_at) VALUES(?,?,?,?,?,?)').run(id(),key,revision,eventType,canonical({ kind, id: key, revision, data, updatedAt }),updatedAt);
    this.pendingChanges.push({ kind, id: key });
    return { kind, id: key, revision, data, updatedAt };
  }
  delete(kind: string, key: string, expected: number, eventType = `${kind}.deleted`): RecordValue<{ deleted: true }> & { deleted: true } {
    if (this.depth === 0) return this.transaction(() => this.delete(kind,key,expected,eventType));
    const current = this.get(kind, key);
    requireThat(current, 'not_found', `${kind} not found`);
    requireThat(current.revision === expected, 'stale_revision');
    const revision = expected + 1, updatedAt = now();
    const record = { kind, id: key, revision, data: { deleted: true as const }, updatedAt, deleted: true as const };
    this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind, key);
    this.db.prepare('INSERT INTO events(id,aggregate_id,revision,type,payload,created_at) VALUES(?,?,?,?,?,?)').run(id(),key,revision,eventType,canonical(record),updatedAt);
    this.pendingChanges.push({ kind, id: key });
    return record;
  }
  enqueue(topic: string, payload: Json, key: string = id()) {
    this.db.prepare('INSERT OR IGNORE INTO outbox(id,topic,payload,created_at) VALUES(?,?,?,?)').run(key,topic,canonical(payload),now()); return key;
  }
  accept(command: ClientCommand, apply: () => Json): Json {
    return this.transaction(() => {
      const hash = digest({ type: command.type, aggregateId: command.aggregateId, expectedRevision: command.expectedRevision, payload: command.payload });
      const previous = this.db.prepare('SELECT digest,result FROM commands WHERE device_id=? AND key=?').get(command.deviceId,command.idempotencyKey);
      if (previous) { requireThat(previous.digest === hash,'idempotency_conflict'); return JSON.parse(String(previous.result)) as Json; }
      const result = apply();
      this.db.prepare('INSERT INTO commands VALUES(?,?,?,?)').run(command.deviceId,command.idempotencyKey,hash,canonical(result));
      return result;
    });
  }
  compactedThrough(): number {
    const row = this.db.prepare("SELECT value FROM ledger_meta WHERE key='compacted_through'").get();
    return row ? Number(row.value) : 0;
  }
  events(after = 0, limit = 200): Event[] {
    requireThat(Number.isSafeInteger(after) && after >= 0 && after <= this.cursor(), 'invalid_cursor');
    requireThat(Number.isSafeInteger(limit) && limit > 0 && limit <= 1000,'invalid_limit');
    const compactedThrough = this.compactedThrough();
    if (after > 0 && after < compactedThrough) {
      throw new Fault('cursor_compacted', `Events through cursor ${compactedThrough} have been compacted; fetch a fresh snapshot.`, 410);
    }
    return this.db.prepare('SELECT * FROM events WHERE cursor>? ORDER BY cursor LIMIT ?').all(after,limit).map(row => ({
      protocolVersion: 1, eventId: String(row.id), feedCursor: Number(row.cursor), aggregateId: String(row.aggregate_id), aggregateRevision: Number(row.revision),
      type: String(row.type), occurredAt: String(row.created_at), payload: JSON.parse(String(row.payload)) as Json,
    }));
  }
  cursor() {
    const latest = Number(this.db.prepare('SELECT COALESCE(MAX(cursor),0) AS n FROM events').get()?.n ?? 0);
    return Math.max(latest, this.compactedThrough());
  }
  compact(options: CompactOptions = {}): CompactResult {
    const retainDoneOutboxMs = options.retainDoneOutboxMs ?? DEFAULT_RETAIN_DONE_OUTBOX_MS;
    const retainEventsCount = options.retainEventsCount ?? DEFAULT_RETAIN_EVENTS_COUNT;
    const nowMs = options.nowMs ?? Date.now();
    requireThat(Number.isFinite(retainDoneOutboxMs) && retainDoneOutboxMs >= 0, 'invalid_retention');
    requireThat(Number.isSafeInteger(retainEventsCount) && retainEventsCount >= 1, 'invalid_retention');
    requireThat(Number.isFinite(nowMs), 'invalid_retention');
    const cutoffDate = new Date(nowMs - retainDoneOutboxMs);
    requireThat(!Number.isNaN(cutoffDate.getTime()), 'invalid_retention');
    const cutoff = cutoffDate.toISOString();
    return this.transaction(() => {
      const outboxResult = this.db.prepare("DELETE FROM outbox WHERE state='done' AND created_at < ?").run(cutoff);
      const threshold = this.db.prepare('SELECT cursor FROM events ORDER BY cursor DESC LIMIT 1 OFFSET ?').get(retainEventsCount);
      const eventsResult = threshold
        ? this.db.prepare('DELETE FROM events WHERE cursor <= ?').run(threshold.cursor as number)
        : { changes: 0 };
      if (threshold && Number(eventsResult.changes) > 0) {
        const watermark = Number(threshold.cursor);
        this.db.prepare(
          "INSERT INTO ledger_meta(key, value) VALUES('compacted_through', ?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)",
        ).run(String(watermark));
      }
      return {
        deletedOutbox: Number(outboxResult.changes),
        deletedEvents: Number(eventsResult.changes),
      };
    });
  }
  snapshot(kinds: string[]) {
    return this.transaction(() => ({ protocolVersion: 1, cursor: this.cursor(), records: kinds.flatMap(kind => this.list(kind)) }));
  }
}
