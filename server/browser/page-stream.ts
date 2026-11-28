import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { requireThat } from '../core/contracts.js';
import type { BrowserControl, BrowserStreamTicket } from './control.js';
import type { BrowserSessions, BrowserViewerFrame } from './sessions.js';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_HANDSHAKE_VIEWERS = 24;

export class BrowserPageStreams {
  private readonly sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1_024,
    perMessageDeflate: false,
  });

  constructor(private sessions: BrowserSessions, private control: BrowserControl) {}

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/v1/browser/stream' && url.pathname !== '/v2/browser/stream') return false;
    requireThat(this.sockets.clients.size < MAX_HANDSHAKE_VIEWERS, 'browser_stream_capacity');
    const ticket = this.control.consumeStreamTicket(url.searchParams.get('ticket') ?? '');
    this.sockets.handleUpgrade(request, socket, head, ws => this.stream(ws, ticket));
    return true;
  }

  private stream(ws: WebSocket, ticket: BrowserStreamTicket) {
    let stopped = false;
    let ticking = false;
    let unsubscribe: (() => void) | undefined;
    let watchedPage: string | undefined;
    let previousStatus = '';
    let lastFrame = 0;
    let pongAt = Date.now();
    const authorized = () => !stopped && this.control.canWatch(ticket);
    const sendFrame = (frame: BrowserViewerFrame) => {
      // Keep the socket queue bounded and leave room for authoritative state messages.
      if (!authorized() || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 384_000 ||
          frame.data.length > MAX_FRAME_BYTES || Date.now() - lastFrame < 65) return;
      lastFrame = Date.now();
      const { data, ...metadata } = frame;
      const header = Buffer.from(JSON.stringify(metadata));
      const bytes = Buffer.allocUnsafe(4);
      bytes.writeUInt32BE(header.length, 0);
      ws.send(Buffer.concat([bytes, header, data]), { binary: true });
    };
    const tick = async () => {
      if (!authorized() || Date.now() - pongAt > 25_000) {
        ws.terminate();
        return;
      }
      if (ticking || ws.readyState !== WebSocket.OPEN) return;
      ticking = true;
      try {
        const status = await this.sessions.viewStatus(ticket.taskId);
        if (!authorized() || status.sessionId !== ticket.sessionId) return;
        const active = status.tabs.find(tab => tab.active);
        const displayed = status.tabs.find(tab => tab.tabId === ticket.tabId) ?? active;
        const nextTab = displayed?.crashed ? undefined : displayed?.tabId;
        const nextPage = nextTab ? `${nextTab}:${displayed?.pageGeneration ?? 0}` : undefined;
        const state = JSON.stringify({
          type: 'status', ...status, displayedTabId: displayed?.tabId ?? null,
          control: this.control.status(ticket.taskId),
        });
        if (state !== previousStatus && ws.bufferedAmount < 768_000) {
          ws.send(state);
          previousStatus = state;
        }
        if (watchedPage === nextPage) return;
        unsubscribe?.();
        unsubscribe = undefined;
        watchedPage = undefined;
        lastFrame = 0;
        if (!nextTab) return;
        const finish = await this.sessions.watchPage(ticket.taskId, ticket.sessionId, nextTab, ticket.deviceId, sendFrame, authorized);
        if (stopped) finish();
        else {
          unsubscribe = finish;
          watchedPage = nextPage;
        }
      } catch {
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'Browser view interrupted');
      } finally {
        ticking = false;
      }
    };
    const timer = setInterval(() => void tick(), 250);
    const heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 10_000);
    timer.unref();
    heartbeat.unref();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      unsubscribe?.();
    };
    ws.on('pong', () => { pongAt = Date.now(); });
    ws.on('message', () => ws.close(1008, 'Read-only browser stream'));
    ws.on('error', () => { stop(); ws.terminate(); });
    ws.once('close', stop);
    void tick();
  }
}
