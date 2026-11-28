import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createConnection, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isPublicWebAddress, resolveWebHost, type WebResolver } from '../research/web-url.js';
import { requireThat } from '../core/contracts.js';

export const MAX_BROWSER_URL_LENGTH = 4096;

const BLOCKED_HOSTNAME_RE = /(^|\.)(localhost|local|internal|lan|home|home\.arpa|test|invalid|onion|metadata\.google\.internal)$/;

function normalizeHostname(rawHost: string): string {
  return rawHost.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
}

export function isBlockedBrowserHostname(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (BLOCKED_HOSTNAME_RE.test(host)) return true;
  // Block single-label non-IP hostnames (e.g. intranet / container service names like "postgres", "metadata").
  if (isIP(host) === 0 && !host.includes('.')) return true;
  return false;
}

/**
 * Synchronous defense-in-depth validation for browser navigation URLs:
 * enforces http(s) scheme, length cap <= 4096, no control chars, blocks private/loopback/metadata
 * IP literals (including octal/hex/decimal IPv4 normalized by WHATWG URL) and internal hostnames.
 */
export function assertSafeBrowserUrl(raw: string): string {
  requireThat(
    typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_BROWSER_URL_LENGTH && !/[\u0000-\u001f\u007f]/.test(raw),
    'browser_web_url_required',
  );
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    requireThat(false, 'browser_web_url_required');
  }
  requireThat(parsed.protocol === 'https:' || parsed.protocol === 'http:', 'browser_web_url_required');
  requireThat(!parsed.username && !parsed.password, 'browser_web_url_required');
  const host = normalizeHostname(parsed.hostname);
  requireThat(!isBlockedBrowserHostname(host), 'browser_ssrf_blocked', 'Navigation to local or private network addresses is blocked.');
  if (isIP(host) !== 0) {
    requireThat(isPublicWebAddress(host), 'browser_ssrf_blocked', 'Navigation to local or private network addresses is blocked.');
  }
  return parsed.href;
}

/**
 * Resolve and validate every IP address for a hostname against public-unicast CIDR rules.
 * Returns all validated IP addresses (IPv4 preferred before IPv6 for reliable dialing on
 * IPv4-only hosts) so callers can dial validated IPs directly (preventing DNS rebinding).
 */
export async function validateBrowserTargetHosts(
  rawHost: string,
  resolver: WebResolver = resolveWebHost,
): Promise<string[]> {
  const host = normalizeHostname(rawHost);
  if (isBlockedBrowserHostname(host)) {
    throw new Error('browser_ssrf_blocked');
  }
  if (isIP(host) !== 0) {
    if (!isPublicWebAddress(host)) throw new Error('browser_ssrf_blocked');
    return [host];
  }
  let addresses: readonly string[];
  try {
    addresses = await resolver(host);
  } catch {
    throw new Error('browser_dns_resolution_failed');
  }
  if (addresses.length === 0 || !addresses.every(addr => isPublicWebAddress(addr))) {
    throw new Error('browser_ssrf_blocked');
  }
  const unique = [...new Set(addresses)];
  const ipv4 = unique.filter(addr => isIP(addr) === 4);
  const ipv6 = unique.filter(addr => isIP(addr) === 6);
  return [...ipv4, ...ipv6];
}

export async function validateBrowserTargetHost(
  rawHost: string,
  resolver: WebResolver = resolveWebHost,
): Promise<string> {
  const addresses = await validateBrowserTargetHosts(rawHost, resolver);
  return addresses[0]!;
}

export interface BrowserEgressProxyOptions {
  resolver?: WebResolver;
  connectTimeoutMs?: number;
  /** Test-only hook to redirect an already-validated public IP to a local fixture server. */
  dialTarget?: (validatedIp: string, port: number, hostname: string) => { host: string; port: number };
}

function parseConnectAuthority(authority: string): { hostname: string; port: number } | null {
  if (!authority || /[\s\u0000-\u001f\u007f]/.test(authority)) return null;
  try {
    const parsed = new URL(`http://${authority}`);
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return null;
    }
    const port = parsed.port ? Number(parsed.port) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: normalizeHostname(parsed.hostname), port };
  } catch {
    return null;
  }
}

const HOP_BY_HOP_HEADERS = new Set([
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'keep-alive',
  'te',
  'trailers',
  'upgrade',
]);

/**
 * Local validating HTTP/CONNECT egress proxy for Chrome (`--proxy-server` + `--proxy-bypass-list=<-loopback>`).
 * Enforces public-unicast IP checks on every direct navigation, HTTPS CONNECT tunnel,
 * 302 redirect target, and DNS resolution, dialing the validated IP directly to defeat DNS rebinding.
 */
export class BrowserEgressProxy {
  private server: Server;
  private sockets = new Set<Duplex>();
  private _port = 0;
  private resolver: WebResolver;
  private connectTimeoutMs: number;
  private dialTarget: (validatedIp: string, port: number, hostname: string) => { host: string; port: number };

  private constructor(options: BrowserEgressProxyOptions = {}) {
    this.resolver = options.resolver ?? resolveWebHost;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.dialTarget = options.dialTarget ?? ((validatedIp, port) => ({ host: validatedIp, port }));
    this.server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head);
    });
    this.server.on('connection', socket => {
      this.trackSocket(socket);
    });
    this.server.on('clientError', (_err, socket) => {
      try {
        if (socket.writable && !socket.destroyed) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        } else {
          socket.destroy();
        }
      } catch {
        // Ignore
      }
    });
  }

  static async start(options: BrowserEgressProxyOptions = {}): Promise<BrowserEgressProxy> {
    const proxy = new BrowserEgressProxy(options);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once('error', reject);
      proxy.server.listen(0, '127.0.0.1', () => {
        proxy.server.off('error', reject);
        resolve();
      });
    });
    const addr = proxy.server.address();
    if (!addr || typeof addr === 'string') {
      await proxy.close();
      throw new Error('browser_proxy_bind_failed');
    }
    proxy._port = addr.port;
    proxy.server.unref();
    return proxy;
  }

  get port(): number {
    return this._port;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  private trackSocket(socket: Duplex): void {
    this.sockets.add(socket);
    const remove = () => { this.sockets.delete(socket); };
    socket.once('close', remove);
    socket.once('error', remove);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '';
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('invalid_proxy_url');
      return;
    }
    if (parsed.protocol !== 'http:') {
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('browser_ssrf_blocked');
      return;
    }
    const hostname = normalizeHostname(parsed.hostname);
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('invalid_proxy_port');
      return;
    }

    let validatedIp: string;
    try {
      validatedIp = await validateBrowserTargetHost(hostname, this.resolver);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'browser_ssrf_blocked';
      const status = code === 'browser_dns_resolution_failed' ? 502 : 403;
      res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(code);
      return;
    }

    const dial = this.dialTarget(validatedIp, port, hostname);
    const forwardHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
        forwardHeaders[k] = v;
      }
    }
    forwardHeaders.host = parsed.host;

    const upstream = httpRequest(
      {
        host: dial.host,
        port: dial.port,
        method: req.method ?? 'GET',
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders,
        timeout: this.connectTimeoutMs,
      },
      upstreamRes => {
        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        }
        upstreamRes.pipe(res);
      },
    );

    upstream.on('timeout', () => {
      upstream.destroy(new Error('upstream_timeout'));
    });
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
      }
      if (!res.writableEnded) res.end('browser_upstream_error');
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    let upstream: Socket | null = null;
    let closed = false;
    const closeBoth = () => {
      if (closed) return;
      closed = true;
      try { upstream?.destroy(); } catch { /* ignore */ }
      try { clientSocket.destroy(); } catch { /* ignore */ }
    };
    clientSocket.on('error', closeBoth);
    clientSocket.on('close', closeBoth);

    const parsed = parseConnectAuthority(req.url ?? '');
    if (!parsed) {
      try {
        if (clientSocket.writable && !clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        }
      } catch { /* ignore */ }
      closeBoth();
      return;
    }

    let validatedIps: string[];
    try {
      validatedIps = await validateBrowserTargetHosts(parsed.hostname, this.resolver);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'browser_ssrf_blocked';
      const status = code === 'browser_dns_resolution_failed' ? '502 Bad Gateway' : '403 Forbidden';
      try {
        if (clientSocket.writable && !clientSocket.destroyed) {
          clientSocket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        }
      } catch { /* ignore */ }
      closeBoth();
      return;
    }

    if (closed || clientSocket.destroyed) return;
    let established = false;
    const candidates = validatedIps.slice(0, 4);

    const dialNext = (index: number) => {
      if (closed || clientSocket.destroyed) return;
      const validatedIp = candidates[index]!;
      const dial = this.dialTarget(validatedIp, parsed.port, parsed.hostname);
      const sock = createConnection({ host: dial.host, port: dial.port });
      upstream = sock;
      this.trackSocket(sock);

      let failedThis = false;
      const tryFallback = (timedOut: boolean) => {
        if (failedThis || established || closed) return;
        failedThis = true;
        try { sock.destroy(); } catch { /* ignore */ }
        if (index + 1 < candidates.length && !clientSocket.destroyed) {
          dialNext(index + 1);
          return;
        }
        if (clientSocket.writable && !clientSocket.destroyed) {
          const reply = timedOut
            ? 'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n'
            : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n';
          try { clientSocket.write(reply); } catch { /* ignore */ }
        }
        closeBoth();
      };

      sock.setTimeout(this.connectTimeoutMs);
      sock.once('timeout', () => {
        if (!established) tryFallback(true);
        else closeBoth();
      });
      sock.on('error', () => {
        if (!established) tryFallback(false);
        else closeBoth();
      });
      sock.on('close', () => {
        if (established || failedThis) {
          if (established) closeBoth();
        } else {
          tryFallback(false);
        }
      });

      sock.once('connect', () => {
        if (closed || failedThis || clientSocket.destroyed) {
          try { sock.destroy(); } catch { /* ignore */ }
          closeBoth();
          return;
        }
        established = true;
        sock.setTimeout(0);
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        } catch {
          closeBoth();
          return;
        }
        if (head.length > 0) sock.write(head);
        sock.pipe(clientSocket);
        clientSocket.pipe(sock);
      });
    };

    dialNext(0);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    this.sockets.clear();
    await new Promise<void>(resolve => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
