import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { assertSafeBrowserUrl, BrowserEgressProxy, validateBrowserTargetHost } from './ssrf-proxy.js';

function proxyGet(proxyPort: number, targetUrl: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function proxyConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port: proxyPort }, () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    sock.on('data', chunk => chunks.push(Buffer.from(chunk)));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

test('assertSafeBrowserUrl blocks local/private/metadata IPs, non-http schemes, and oversized URLs', () => {
  assert.equal(assertSafeBrowserUrl('https://example.com/path?q=1'), 'https://example.com/path?q=1');

  for (const blocked of [
    'file:///etc/passwd',
    'chrome://password-manager/passwords',
    'chrome-extension://abcdef/popup.html',
    'devtools://devtools/bundled/inspector.html',
    'javascript:alert(1)',
    'http://127.0.0.1:4518/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://localhost:11434/api/tags',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://10.0.0.1/admin',
    'http://100.64.0.1/tailscale',
    'http://192.168.1.1/',
    'https://example.com/' + 'a'.repeat(4100),
  ]) {
    assert.throws(() => assertSafeBrowserUrl(blocked), `Expected ${blocked} to be rejected`);
  }
});

test('BrowserEgressProxy blocks direct loopback/metadata/IPv6 SSRF, CONNECT tunnels, DNS rebinding, and 302 redirects', async () => {
  // Internal secret server on 127.0.0.1 that must NEVER be reached through the browser proxy
  let internalHits = 0;
  const internalServer = createServer((_req, res) => {
    internalHits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('INTERNAL_SECRET');
  });
  await new Promise<void>(resolve => internalServer.listen(0, '127.0.0.1', resolve));
  const internalAddr = internalServer.address();
  assert.ok(internalAddr && typeof internalAddr !== 'string');

  // Simulated external public server that returns a 302 redirect to internal loopback / metadata
  const redirectServer = createServer((req, res) => {
    if (req.url === '/to-loopback') {
      res.writeHead(302, { location: `http://127.0.0.1:${internalAddr.port}/secret` });
      res.end();
      return;
    }
    if (req.url === '/to-metadata') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('PUBLIC_OK');
  });
  await new Promise<void>(resolve => redirectServer.listen(0, '127.0.0.1', resolve));
  const redirectAddr = redirectServer.address();
  assert.ok(redirectAddr && typeof redirectAddr !== 'string');

  const proxy = await BrowserEgressProxy.start({
    resolver: async hostname => {
      if (hostname === 'public.example.com') return ['93.184.216.34'];
      if (hostname === 'rebind.example.com') return ['93.184.216.34', '127.0.0.1'];
      if (hostname === 'meta.example.com') return ['169.254.169.254'];
      if (hostname === 'v6loop.example.com') return ['::1'];
      return ['127.0.0.1'];
    },
    dialTarget: (validatedIp, port, hostname) => {
      // Only redirect validated public.example.com (93.184.216.34) to our local fixture server
      if (hostname === 'public.example.com' && validatedIp === '93.184.216.34') {
        return { host: '127.0.0.1', port: redirectAddr.port };
      }
      return { host: validatedIp, port };
    },
  });

  try {
    // 1. Direct HTTP requests to loopback, cloud metadata, and IPv6 loopback are blocked (403)
    const rLoop = await proxyGet(proxy.port, `http://127.0.0.1:${internalAddr.port}/secret`);
    assert.equal(rLoop.status, 403);
    const rMeta = await proxyGet(proxy.port, 'http://169.254.169.254/latest/meta-data/');
    assert.equal(rMeta.status, 403);
    const rV6 = await proxyGet(proxy.port, 'http://[::1]/');
    assert.equal(rV6.status, 403);
    const rHex = await proxyGet(proxy.port, `http://0x7f000001:${internalAddr.port}/secret`);
    assert.equal(rHex.status, 403);

    // 2. HTTPS CONNECT tunnels to private/metadata/loopback hosts are blocked (403)
    assert.match(await proxyConnect(proxy.port, `127.0.0.1:${internalAddr.port}`), /^HTTP\/1\.1 403 Forbidden/);
    assert.match(await proxyConnect(proxy.port, '169.254.169.254:80'), /^HTTP\/1\.1 403 Forbidden/);
    assert.match(await proxyConnect(proxy.port, '[::1]:443'), /^HTTP\/1\.1 403 Forbidden/);

    // 3. DNS rebinding / mixed private+public records are blocked
    const rRebind = await proxyGet(proxy.port, 'http://rebind.example.com/');
    assert.equal(rRebind.status, 403);
    const rMetaDns = await proxyGet(proxy.port, 'http://meta.example.com/');
    assert.equal(rMetaDns.status, 403);
    const rV6Dns = await proxyGet(proxy.port, 'http://v6loop.example.com/');
    assert.equal(rV6Dns.status, 403);
    await assert.rejects(validateBrowserTargetHost('rebind.example.com', async () => ['93.184.216.34', '127.0.0.1']), /browser_ssrf_blocked/);
    await assert.rejects(validateBrowserTargetHost('teredo.example.com', async () => ['2001:0::1']), /browser_ssrf_blocked/);
    await assert.rejects(validateBrowserTargetHost('docv6.example.com', async () => ['2001:db8::1']), /browser_ssrf_blocked/);
    assert.equal(
      await validateBrowserTargetHost('ssl.gstatic.com', async () => ['2001:4860:4827:7800::', '142.251.154.120']),
      '142.251.154.120',
    );

    // 4. External 302 redirect to http://127.0.0.1:<port> or http://169.254.169.254/ is blocked on redirect follow
    const step1 = await proxyGet(proxy.port, 'http://public.example.com/to-loopback');
    assert.equal(step1.status, 302);
    const redirectLocation = String(step1.headers.location);
    assert.equal(redirectLocation, `http://127.0.0.1:${internalAddr.port}/secret`);
    const step2 = await proxyGet(proxy.port, redirectLocation);
    assert.equal(step2.status, 403);

    const metaStep1 = await proxyGet(proxy.port, 'http://public.example.com/to-metadata');
    assert.equal(metaStep1.status, 302);
    const metaStep2 = await proxyGet(proxy.port, String(metaStep1.headers.location));
    assert.equal(metaStep2.status, 403);

    // 5. Legitimate public target succeeds
    const ok = await proxyGet(proxy.port, 'http://public.example.com/ok');
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 'PUBLIC_OK');

    // Internal secret server was NEVER touched
    assert.equal(internalHits, 0);
  } finally {
    await proxy.close();
    await Promise.all([
      new Promise<void>(resolve => internalServer.close(() => resolve())),
      new Promise<void>(resolve => redirectServer.close(() => resolve())),
    ]);
  }
});
