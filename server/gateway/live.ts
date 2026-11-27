import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { Fault, formatErrorForLog, type Data, type RecordValue } from '../core/contracts.js';
import { Ledger } from '../core/ledger.js';
import { interruptedSubagent } from '../pi-adapter/subagent-contract.js';

export interface LiveFeedOptions {
  keepaliveMs?: number;
  heartbeatMs?: number;
}

/** Live projections are replaceable snapshots, not commands or replayable effects. */
export class LiveFeed {
  private records = new Map<string,RecordValue>();
  private timers = new Map<string,ReturnType<typeof setTimeout>>();
  private checkpoints = new Map<string,number>();
  private events = new EventEmitter();
  private connections = new Map<string,number>();
  private responses = new Set<ServerResponse>();
  private cleanups = new Set<() => void>();
  close() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const cleanup of [...this.cleanups]) {
      try { cleanup(); } catch { /* ignore */ }
    }
    for (const response of [...this.responses]) {
      try { response.end(); } catch { try { response.destroy(); } catch { /* ignore */ } }
    }
    this.responses.clear();
    this.connections.clear();
  }
  constructor(private db: Ledger, private options: LiveFeedOptions = {}) { this.events.setMaxListeners(32); }
  snapshot() { return [...this.records.values()]; }
  subscribe(listener: (frame: unknown) => void) { this.events.on('frame',listener); return () => this.events.off('frame',listener); }
  publish(kind: string, id: string, data: Data) {
    const key = `${kind}:${id}`, previous = this.records.get(key);
    let record: RecordValue = { kind,id,revision: previous?.revision ?? 0,updatedAt: previous?.updatedAt ?? new Date().toISOString(),data: { ...data,streaming: true } };
    if (Date.now()-(this.checkpoints.get(key) ?? 0) >= 2000) {
      const saved = this.db.get(kind,id);
      record = this.db.put(kind,id,saved?.revision ?? 0,record.data);
      this.checkpoints.set(key,Date.now());
    }
    this.records.set(key,record);
    if (!previous) this.events.emit('frame',{ type: 'live',record });
    else if (!this.timers.has(key)) this.timers.set(key,setTimeout(() => {
      this.timers.delete(key);
      try {
        const current = this.records.get(key);
        if (current) this.events.emit('frame',{ type: 'live',record: current });
      } catch (error) {
        console.error('Live feed publish timer failed:', formatErrorForLog(error));
      }
    },50));
  }
  finish(kind: string, id: string, data: Data) {
    const key = `${kind}:${id}`;
    clearTimeout(this.timers.get(key)); this.timers.delete(key); this.checkpoints.delete(key);
    const previous = this.db.get(kind,id);
    const record = this.db.put(kind,id,previous?.revision ?? 0,{ ...data,streaming: false });
    this.records.delete(key);
    this.events.emit('frame',{ type: 'settled',record });
    return record;
  }
  interrupt(taskId: string) {
    for (const record of this.snapshot()) if (record.data.taskId === taskId) this.finish(record.kind,record.id,{ ...record.data, ...(record.kind === 'subagent_run' ? interruptedSubagent(record.data) : {}), interrupted: true });
  }
  /** Signed POST stream. Reconnection sends a fresh snapshot, never reruns work. */
  serve(response: ServerResponse, deviceId: string, kinds: string[]) {
    const count = this.connections.get(deviceId) ?? 0;
    if (count >= 4) { response.writeHead(429); response.end(JSON.stringify({ message: 'Too many live connections' })); return; }
    // Fetch and serialize initial snapshot BEFORE writing 200 headers so errors return a normal HTTP error status.
    const snapshot = this.db.snapshot(kinds);
    let cursor = snapshot.cursor;
    const initialFrame = `data: ${JSON.stringify({ type: 'snapshot', ...snapshot, live: this.snapshot() })}\n\n`;
    this.connections.set(deviceId,count+1); this.responses.add(response);
    response.writeHead(200,{ 'content-type': 'text/event-stream; charset=utf-8','cache-control': 'no-store','x-accel-buffering': 'no' });
    response.flushHeaders();
    let closed = false;
    let consecutivePollErrors = 0;
    const closeConnection = (destroy = false) => {
      cleanup();
      if (!response.writableEnded && !response.destroyed) {
        try { if (destroy) response.destroy(); else response.end(); } catch { try { response.destroy(); } catch { /* ignore */ } }
      }
    };
    const write = (chunk: string) => {
      if (closed || response.writableEnded || response.destroyed) return;
      try {
        if (response.writableLength > 2*1024*1024) { closeConnection(true); return; }
        response.write(chunk);
      } catch {
        closeConnection(true);
      }
    };
    const send = (frame: unknown) => {
      if (closed || response.writableEnded || response.destroyed) return;
      try {
        write(`data: ${JSON.stringify(frame)}\n\n`);
      } catch {
        closeConnection(true);
      }
    };
    const unsubscribe = this.subscribe(send);
    const tick = setInterval(() => {
      if (closed || response.writableEnded || response.destroyed) { closeConnection(); return; }
      try {
        if (!this.db.db.isOpen) { closeConnection(); return; }
        if (this.db.get('device',deviceId)?.data.revoked !== false) { closeConnection(); return; }
        const events = this.db.events(cursor,200);
        consecutivePollErrors = 0;
        if (events.length) {
          cursor = events.at(-1)!.feedCursor;
          const records = events.map(event => z.object({ kind: z.string() }).passthrough().parse(event.payload)).filter(record => kinds.includes(record.kind));
          if (records.length) send({ type: 'records',records,cursor });
        }
      } catch (error) {
        if (error instanceof Fault && error.code === 'cursor_compacted') {
          try {
            const resync = this.db.snapshot(kinds);
            cursor = resync.cursor;
            consecutivePollErrors = 0;
            send({ type: 'snapshot', ...resync, live: this.snapshot(), resync: true });
            return;
          } catch {
            closeConnection(true);
            return;
          }
        }
        consecutivePollErrors++;
        console.error('Live feed poll error:', formatErrorForLog(error));
        if (!this.db.db.isOpen || consecutivePollErrors >= 10) closeConnection(true);
      }
    },50);
    const heartbeat = setInterval(() => {
      try { send({ type: 'heartbeat' }); } catch { closeConnection(true); }
    },this.options.heartbeatMs ?? 10000);
    const keepalive = setInterval(() => {
      try { write(': keepalive\n\n'); } catch { closeConnection(true); }
    },this.options.keepaliveMs ?? 25000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.cleanups.delete(cleanup);
      this.responses.delete(response);
      clearInterval(tick);
      clearInterval(heartbeat);
      clearInterval(keepalive);
      unsubscribe();
      const remaining = (this.connections.get(deviceId) ?? 1)-1;
      if (remaining > 0) this.connections.set(deviceId,remaining); else this.connections.delete(deviceId);
    };
    this.cleanups.add(cleanup);
    response.once('error',() => closeConnection(true));
    response.once('close', cleanup);
    write(initialFrame);
  }
}
