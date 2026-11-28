import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { z } from 'zod';
import { Command, EnvironmentCommand, Fault, requireThat } from '../core/contracts.js';
import { AllowedQueryType, EnvironmentPairing, EnvironmentQuery, LegacyPairing, LegacyQuery, httpRequestSigningPayload } from '../environment/contracts.js';
import { applyUploadSigningPayload } from '../environment/updater.js';
import { Coordinator, publicKinds } from './coordinator.js';
import { BrowserPageStreams } from '../browser/page-stream.js';

export const REPLAY_WINDOW_MS = 300_000;
export const MAX_REPLAY_ENTRIES = 10_000;

export class ReplayCache {
  private entries = new Map<string, number>();
  constructor(private maxEntries = MAX_REPLAY_ENTRIES) {}
  get size() { return this.entries.size; }
  private sweepHead(now: number, limit = 8) {
    let checked = 0;
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt > now) break;
      this.entries.delete(key);
      if (++checked >= limit) break;
    }
  }
  private prune(now: number) {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(key);
    }
  }
  consume(key: string, expiresAt: number, now = Date.now()): boolean {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      if (existing > now) return false;
      this.entries.delete(key);
    }
    this.sweepHead(now);
    if (this.entries.size >= this.maxEntries) this.prune(now);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, expiresAt);
    return true;
  }
}

export function httpServer(coordinator: Coordinator, pairingToken: string, options: { internalToken?: string } = {}) {
  let pairingUsed = coordinator.db.list('device').length > 0;
  const replayCache = new ReplayCache();
  const expectedInternalAuth = options.internalToken && options.internalToken.length >= 32
    ? createHash('sha256').update(`Bearer ${options.internalToken}`).digest()
    : null;
  const consumeReplay = (version: number, operation: string, deviceId: string, signature: string, bytes: Buffer, issuedAt: number) => {
    const key = createHash('sha256')
      .update(`${version}:${operation}:${deviceId}:${signature}:`)
      .update(bytes)
      .digest('hex');
    requireThat(replayCache.consume(key, issuedAt + REPLAY_WINDOW_MS), 'replayed_request');
  };
  const requireInternalDrainAuth = (req: IncomingMessage) => {
    const remote = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) throw new Fault('forbidden', 'Loopback only', 403);
    if (!expectedInternalAuth) throw new Fault('unauthorized', 'Internal drain token unavailable', 401);
    const supplied = createHash('sha256').update(String(req.headers.authorization ?? '')).digest();
    if (!timingSafeEqual(supplied, expectedInternalAuth)) throw new Fault('unauthorized', 'Invalid internal token', 401);
  };
  const server = createServer(async (req,res) => {
    res.setHeader('content-type','application/json'); res.setHeader('cache-control','no-store'); res.setHeader('x-content-type-options','nosniff');
    res.setHeader('x-outpost-environment-id', coordinator.environment.environmentId);
    try {
      if (req.method === 'GET' && req.url === '/health') { res.end(JSON.stringify({ status: 'ready',protocolVersion: 1,mode: 'private-agent',inference: coordinator.runtimeStatus().configured ? 'configured' : 'unconfigured' })); return; }
      if (req.method === 'GET' && req.url === '/v2/environment') {
        res.setHeader('x-outpost-protocol-version', '2');
        res.end(JSON.stringify(coordinator.environmentDescriptor())); return;
      }
      if (req.method === 'POST' && req.url === '/internal/drain') {
        requireInternalDrainAuth(req);
        res.end(JSON.stringify(coordinator.softDrain()));
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/drain/cancel') {
        requireInternalDrainAuth(req);
        res.end(JSON.stringify(coordinator.cancelSoftDrain()));
        return;
      }
      if (req.method === 'POST' && req.url === '/v2/update/apply') {
        coordinator.environment.requireProtocol(2);
        res.setHeader('x-outpost-protocol-version', '2');
        const headerStr = (name: string) => {
          const val = req.headers[name];
          return typeof val === 'string' && val.length > 0 ? val : null;
        };
        const deviceId = z.uuid().parse(headerStr('x-outpost-device-id'));
        const environmentId = z.uuid().parse(headerStr('x-outpost-environment-id'));
        const issuedAt = z.coerce.number().int().parse(headerStr('x-outpost-issued-at'));
        const sha256 = z.string().regex(/^[a-f0-9]{64}$/).parse(headerStr('x-outpost-sha256'));
        const manifestB64 = z.string().min(4).max(65536).parse(headerStr('x-outpost-manifest'));
        const signature = z.string().min(1).parse(headerStr('x-outpost-signature'));
        requireThat(Math.abs(Date.now() - issuedAt) < REPLAY_WINDOW_MS, 'expired_request');
        const payload = applyUploadSigningPayload(environmentId, deviceId, issuedAt, sha256, manifestB64);
        coordinator.devices.authenticate(deviceId, payload, signature);
        coordinator.environment.requireTarget(environmentId);
        consumeReplay(2, 'update.apply', deviceId, signature, payload, issuedAt);
        const manifestBytes = Buffer.from(manifestB64, 'base64');
        const result = await coordinator.updater.stageAndApply(req, sha256, manifestBytes);
        res.statusCode = 202;
        res.end(JSON.stringify(result));
        return;
      }
      requireThat(req.method === 'POST','method_not_allowed');
      const requestPath = req.url ?? '';
      const route = /^\/v(\d+)\/(commands|query|agent|browser|artifact|pair|pair-device|stream|update\/rollback)$/.exec(requestPath);
      if (!route) throw new Fault('not_found', 'Endpoint not found', 404);
      const version = Number(route[1]), operation = route[2]!;
      if (operation === 'update/rollback' && version !== 2) throw new Fault('not_found', 'Endpoint not found', 404);
      coordinator.environment.requireProtocol(version);
      res.setHeader('x-outpost-protocol-version', String(version));
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; requireThat(size <= 1024*1024,'request_too_large'); chunks.push(bytes); }
      const bytes = Buffer.concat(chunks), raw: unknown = JSON.parse(bytes.toString('utf8'));
      const envelope = z.object({ protocolVersion: z.unknown().optional() }).parse(raw);
      const expectedVersion = version === 2 ? 2 : operation === 'commands' ? 1 : undefined;
      if (envelope.protocolVersion !== expectedVersion) {
        throw new Fault('unsupported_protocol', 'Request protocol must match its API route. Do not downgrade environment-bound requests.', 426);
      }
      if (operation === 'pair') {
        const pair = version === 2 ? EnvironmentPairing.parse(raw) : LegacyPairing.parse(raw);
        if ('environmentId' in pair) coordinator.environment.requireTarget(pair.environmentId);
        requireThat(!pairingUsed && pairingToken.length >= 32,'pairing_closed');
        requireThat(timingSafeEqual(createHash('sha256').update(pair.token).digest(),createHash('sha256').update(pairingToken).digest()),'invalid_pairing_token');
        const result = coordinator.devices.pair(pair.deviceId,pair.name,pair.publicKey); pairingUsed = true; res.end(JSON.stringify(result)); return;
      }
      const parsed = operation === 'commands'
        ? (version === 2 ? EnvironmentCommand.parse(raw) : Command.parse(raw))
        : (version === 2 ? EnvironmentQuery.parse(raw) : LegacyQuery.parse(raw));
      requireThat(Math.abs(Date.now()-parsed.issuedAt) < REPLAY_WINDOW_MS,'expired_request');
      const signature = z.string().parse(req.headers['x-outpost-signature']);
      const signingPayload = httpRequestSigningPayload('POST', requestPath, bytes);
      coordinator.devices.authenticate(parsed.deviceId, signingPayload, signature);
      if ('environmentId' in parsed) coordinator.environment.requireTarget(parsed.environmentId);
      if (operation === 'stream') {
        if (parsed.type !== 'subscribe') throw new Fault('invalid_request_type', 'Stream endpoint requires type "subscribe"', 400);
        coordinator.live.serve(res,parsed.deviceId,publicKinds);
        return;
      }
      if (operation === 'commands') res.end(JSON.stringify(coordinator.command(parsed)));
      else if (operation === 'query') {
        if (!AllowedQueryType.safeParse(parsed.type).success) throw new Fault('invalid_query_type', 'Unsupported query type', 400);
        res.end(JSON.stringify(await coordinator.query(parsed.type,parsed.payload,parsed.deviceId)));
      }
      else if (operation === 'agent') {
        if (parsed.type !== 'agent') throw new Fault('invalid_request_type', 'Agent endpoint requires type "agent"', 400);
        consumeReplay(version, operation, parsed.deviceId, signature, bytes, parsed.issuedAt);
        res.end(JSON.stringify(await coordinator.agentRequest(parsed.deviceId,parsed.payload)));
      }
      else if (operation === 'browser') {
        if (parsed.type !== 'browser') throw new Fault('invalid_request_type', 'Browser endpoint requires type "browser"', 400);
        requireThat(coordinator.browserControl, 'browser_unavailable');
        consumeReplay(version, operation, parsed.deviceId, signature, bytes, parsed.issuedAt);
        res.end(JSON.stringify(await coordinator.browserControl.request(parsed.deviceId, parsed.payload)));
      }
      else if (operation === 'artifact') {
        if (parsed.type !== 'download' && parsed.type !== 'artifact') throw new Fault('invalid_request_type', 'Artifact endpoint requires type "download" or "artifact"', 400);
        const key = z.string().parse(parsed.payload.artifactId), artifact = coordinator.db.need('artifact',key), data = coordinator.artifacts.read(key);
        res.setHeader('content-type','application/octet-stream'); res.setHeader('content-disposition',`attachment; filename*=UTF-8''${encodeURIComponent(String(artifact.data.name))}`); res.end(data);
      } else if (operation === 'pair-device') {
        if (parsed.type !== 'pair') throw new Fault('invalid_request_type', 'Device enrollment endpoint requires type "pair"', 400);
        requireThat(!coordinator.maintenance.holding, 'maintenance_in_progress');
        const pair = z.strictObject({ deviceId: z.uuid(),name: z.string().min(1).max(80),publicKey: z.string() }).parse(parsed.payload);
        consumeReplay(version, operation, parsed.deviceId, signature, bytes, parsed.issuedAt);
        res.end(JSON.stringify(coordinator.devices.pair(pair.deviceId,pair.name,pair.publicKey)));
      } else if (operation === 'update/rollback' && version === 2) {
        if (parsed.type !== 'update.rollback') throw new Fault('invalid_request_type', 'Rollback endpoint requires type "update.rollback"', 400);
        consumeReplay(version, operation, parsed.deviceId, signature, bytes, parsed.issuedAt);
        const result = await coordinator.updater.rollback();
        res.statusCode = 202;
        res.end(JSON.stringify(result));
      } else throw new Fault('not_found','Endpoint not found',404);
    } catch (error) {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }
      const status = error instanceof Fault ? error.status : 400;
      if (status === 413 || status === 408) res.setHeader('connection', 'close');
      res.statusCode = status;
      res.end(JSON.stringify({ error: error instanceof Fault ? error.code : 'invalid_request',message: error instanceof Fault ? error.message : 'Request failed validation' }));
    }
  });
  const browserStreams = coordinator.browsers && coordinator.browserControl
    ? new BrowserPageStreams(coordinator.browsers, coordinator.browserControl)
    : undefined;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { socket.destroy(); });
    try {
      if (!browserStreams?.upgrade(req, socket, head)) {
        if (!socket.destroyed && socket.writable) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        }
        socket.destroy();
      }
    } catch {
      if (!socket.destroyed && socket.writable) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
      socket.destroy();
    }
  });
  return server;
}
