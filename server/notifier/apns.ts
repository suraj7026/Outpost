import { connect, type ClientHttp2Session } from 'node:http2';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import { Ledger } from '../core/ledger.js';
import { id, requireThat } from '../core/contracts.js';

export interface APNsConfig {
  teamId: string;
  keyId: string;
  privateKeyPEM: string;
  topic: string;
  environment: 'sandbox' | 'production';
  endpoint?: string;
}
export interface APNsResult { status: number; reason: string | null }
export type PushTransport = (token: string, noticeId: string, config: APNsConfig) => Promise<APNsResult>;

export const APNS_JWT_TTL_MS = 45 * 60_000;
const APNS_SESSION_IDLE_MS = 60_000;
const APNS_TOKEN_PATTERN = /^[a-fA-F0-9]{64,200}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_SAFE_PATTERN = /^[^\r\n\x00-\x1f\x7f]{1,256}$/;

interface CachedJwt { token: string; mintedAt: number; keyFingerprint: string }
interface CachedSession {
  session: ClientHttp2Session;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const jwtCache = new Map<string, CachedJwt>();
const sessionCache = new Map<string, CachedSession>();

export function getAPNsJwt(config: APNsConfig, nowMs = Date.now()): string {
  requireThat(HEADER_SAFE_PATTERN.test(config.teamId) && HEADER_SAFE_PATTERN.test(config.keyId), 'invalid_apns_config');
  const cacheKey = `${config.teamId}:${config.keyId}`;
  const keyFingerprint = createHash('sha256').update(config.privateKeyPEM).digest('hex');
  const cached = jwtCache.get(cacheKey);
  if (cached && cached.keyFingerprint === keyFingerprint && nowMs - cached.mintedAt < APNS_JWT_TTL_MS) {
    return cached.token;
  }
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: config.keyId })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: config.teamId, iat: Math.floor(nowMs / 1000) })).toString('base64url');
  const content = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(content), {
    key: createPrivateKey(config.privateKeyPEM),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const token = `${content}.${signature}`;
  jwtCache.set(cacheKey, { token, mintedAt: nowMs, keyFingerprint });
  return token;
}

function getAPNsSession(authority: string): CachedSession {
  const existing = sessionCache.get(authority);
  if (existing && !existing.session.closed && !existing.session.destroyed) {
    if (existing.idleTimer) { clearTimeout(existing.idleTimer); existing.idleTimer = undefined; }
    return existing;
  }
  const session = connect(authority);
  const entry: CachedSession = { session, inFlight: 0, idleTimer: undefined };
  const drop = () => {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (sessionCache.get(authority) === entry) sessionCache.delete(authority);
  };
  session.on('goaway', () => { drop(); session.close(); });
  session.on('error', () => { drop(); });
  session.on('close', drop);
  sessionCache.set(authority, entry);
  return entry;
}

function releaseAPNsSession(authority: string, entry: CachedSession) {
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  if (entry.inFlight === 0 && !entry.session.closed && !entry.session.destroyed && sessionCache.get(authority) === entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.inFlight === 0 && sessionCache.get(authority) === entry) {
        sessionCache.delete(authority);
        entry.session.close();
      }
    }, APNS_SESSION_IDLE_MS);
    entry.idleTimer.unref();
  }
}

export function clearAPNsCaches() {
  jwtCache.clear();
  for (const [, entry] of sessionCache) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try { entry.session.destroy(); } catch { /* ignore */ }
  }
  sessionCache.clear();
}

export const sendAPNs: PushTransport = async (token, noticeId, config) => {
  requireThat(APNS_TOKEN_PATTERN.test(token), 'invalid_push_token');
  requireThat(UUID_PATTERN.test(noticeId), 'invalid_notice_id');
  requireThat(HEADER_SAFE_PATTERN.test(config.topic), 'invalid_apns_topic');
  const bearer = getAPNsJwt(config);
  const authority = config.endpoint ?? (config.environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com');
  const entry = getAPNsSession(authority);
  entry.inFlight++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: APNsResult | Error, destroySession = false) => {
      if (settled) return;
      settled = true;
      entry.session.off('error', onSessionError);
      entry.session.off('close', onSessionClose);
      if (destroySession) {
        if (sessionCache.get(authority) === entry) sessionCache.delete(authority);
        try { entry.session.destroy(); } catch { /* ignore */ }
      }
      releaseAPNsSession(authority, entry);
      if (result instanceof Error) reject(result); else resolve(result);
    };
    const onSessionError = (error: Error) => finish(error, true);
    const onSessionClose = () => finish(Error('APNs session closed'));
    entry.session.once('error', onSessionError);
    entry.session.once('close', onSessionClose);
    let request: ReturnType<ClientHttp2Session['request']>;
    try {
      request = entry.session.request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        authorization: `bearer ${bearer}`,
        'apns-topic': config.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-collapse-id': noticeId,
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
      });
    } catch (error) {
      finish(error instanceof Error ? error : Error('APNs request failed'), true);
      return;
    }
    request.setTimeout(10_000, () => {
      try { request.close(); } catch { /* ignore */ }
      finish(Error('APNs timeout'));
    });
    let status = 0, body = '';
    request.on('response', headers => { status = Number(headers[':status']); });
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > 8192) {
        try { request.close(); } catch { /* ignore */ }
        finish(Error('APNs response too large'));
      }
    });
    request.on('error', error => finish(error));
    request.on('end', () => {
      try {
        const parsed: unknown = body ? JSON.parse(body) : {};
        const result = z.object({ reason: z.string().optional() }).parse(parsed);
        finish({ status, reason: result.reason ?? null });
      } catch {
        finish(Error('Invalid APNs response'));
      }
    });
    request.end(JSON.stringify({ aps: { alert: { title: 'Outpost', body: 'Your workspace has an update.' }, sound: 'default' }, noticeId }));
  });
};

interface Token { deviceId: string; token: string; topic: string; environment: 'sandbox' | 'production'; disabled: boolean }
export class Notifications {
  private delivering = new Set<string>();
  constructor(private db: Ledger) {}
  register(deviceId: string, token: string, topic: string, environment: 'sandbox' | 'production') {
    requireThat(APNS_TOKEN_PATTERN.test(token), 'invalid_push_token');
    requireThat(HEADER_SAFE_PATTERN.test(topic), 'invalid_apns_topic');
    requireThat(!this.db.need<{ revoked: boolean }>('device', deviceId).data.revoked, 'revoked_device');
    const key = `${deviceId}:${topic}:${environment}`;
    return this.db.put<Token>('push_token', key, this.db.get('push_token', key)?.revision ?? 0, { deviceId, token, topic, environment, disabled: false });
  }
  async deliver(noticeId: string, config: APNsConfig, transport = sendAPNs) {
    requireThat(HEADER_SAFE_PATTERN.test(noticeId), 'invalid_notice_id');
    if (this.delivering.has(noticeId)) return;
    this.delivering.add(noticeId);
    try {
      const notice = this.db.need('inbox', noticeId);
      if (notice.data.state !== 'pending') return;
      for (const token of this.db.list<Token>('push_token')) {
        const data = token.data, device = this.db.need<{ revoked: boolean }>('device', data.deviceId);
        if (data.disabled || device.data.revoked || data.topic !== config.topic || data.environment !== config.environment) continue;
        if (!APNS_TOKEN_PATTERN.test(data.token)) continue;
        const key = `${noticeId}:${token.id}`, previous = this.db.get('push_delivery', key);
        if (previous?.data.state === 'accepted' || Number(previous?.data.attempts ?? 0) >= 5 || Number(previous?.data.retryAt ?? 0) > Date.now()) continue;
        let result: APNsResult;
        try { result = await transport(data.token, noticeId, config); } catch { result = { status: 0, reason: 'transport_unavailable' }; }
        const attempts = Number(previous?.data.attempts ?? 0) + 1;
        this.db.transaction(() => {
          this.db.put('push_attempt', id(), 0, { noticeId, deviceId: data.deviceId, ...result });
          this.db.put('push_delivery', key, previous?.revision ?? 0, { state: result.status === 200 ? 'accepted' : 'retry', attempts, retryAt: Date.now() + Math.min(3600000, 1000 * 2 ** attempts) });
          if (result.status === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(result.reason ?? '')) this.db.put('push_token', token.id, token.revision, { ...data, disabled: true });
        });
      }
    } finally {
      this.delivering.delete(noticeId);
    }
  }
}
