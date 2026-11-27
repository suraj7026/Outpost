import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { loadBuffer } from 'cheerio';
import { z } from 'zod';
import { assertSafeBrowserUrl, validateBrowserTargetHost } from '../browser/ssrf-proxy.js';
import { requireThat } from '../core/contracts.js';
import { registerBuiltin } from '../policy/auto-policy.js';
import type { Gate } from '../policy/trust.js';
import { webAbortable } from './web-contracts.js';

const Fetch = z.strictObject({ url: z.url().max(4096), offset: z.number().int().nonnegative().optional() });
const Search = z.strictObject({ query: z.string().trim().min(1).max(400), maxResults: z.number().int().min(1).max(10).optional() });
const SearchResponse = z.object({ results: z.array(z.unknown()) });
const SearchHit = z.object({ url: z.string(), title: z.string(), content: z.string().optional() });
const maxBytes = 1024 * 1024;
const pageChars = 12_000;
const redirects = new Set([301, 302, 303, 307, 308]);

function publicUrl(raw: string, base?: URL) {
  const url = new URL(assertSafeBrowserUrl(base ? new URL(raw, base).href : raw));
  requireThat(!url.username && !url.password, 'web_url_credentials_forbidden');
  url.hash = '';
  return url;
}

function safeLink(raw: string, base?: URL) {
  try { return publicUrl(raw, base).href; } catch { return null; }
}

async function readResponse(url: URL, signal: AbortSignal, address?: string) {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const options = {
      agent: false as const,
      signal,
      headers: { Host: url.host, 'Accept-Encoding': 'identity', 'User-Agent': 'Outpost' },
      ...(address ? { hostname: address, ...(isIP(hostname) ? {} : { servername: hostname }) } : {}),
    };
    request(url, options, resolve).on('error', reject).end();
  });
  return response;
}

async function readBody(response: import('node:http').IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of response) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      bytes += buffer.length;
      requireThat(bytes <= maxBytes, 'web_response_too_large');
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    response.destroy();
  }
}

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

function extractHtml(body: Buffer, url: URL) {
  const $ = loadBuffer(body);
  const title = clean($('title').first().text()).slice(0, 300);
  $('script, style, template, noscript, svg, iframe, [hidden]').remove();
  const content = $('main, [role="main"], article').first();
  const root = content.length ? content : $('body');
  const links = new Set<string>();
  root.find('a[href]').each((_, anchor) => {
    const href = $(anchor).attr('href');
    const link = href && safeLink(href, url);
    if (link) links.add(link);
    if (links.size >= 30) return false;
  });
  root.find('br, p, li, tr, h1, h2, h3, h4, h5, h6, pre, section, div').after('\n');
  const text = root.text().split('\n').map(clean).filter(Boolean).join('\n');
  return { title, text, links: [...links] };
}

async function fetchPublic(rawUrl: string, offset: number, signal: AbortSignal) {
  let url = publicUrl(rawUrl);
  signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  for (let hop = 0; hop <= 5; hop++) {
    const address = await webAbortable(validateBrowserTargetHost(url.hostname), signal);
    // Dial the validated address while keeping the original HTTP Host and TLS server name.
    const response = await readResponse(url, signal, address);
    const status = response.statusCode ?? 0;
    if (redirects.has(status)) {
      response.destroy();
      requireThat(response.headers.location && hop < 5, 'web_redirect_limit');
      url = publicUrl(response.headers.location, url);
      continue;
    }
    const type = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    const html = type === 'text/html' || type === 'application/xhtml+xml';
    const plain = type === 'text/plain' || type === 'application/json';
    if (status < 200 || status >= 300 || (!html && !plain)) {
      response.destroy();
      return { url: url.href, status, contentType: type ?? null, text: null, source: 'external_untrusted' };
    }
    const body = await readBody(response);
    const { title, text, links } = html ? extractHtml(body, url) : { title: '', text: body.toString('utf8'), links: [] };
    const end = Math.min(text.length, offset + pageChars);
    return { url: url.href, status, title, text: text.slice(offset, end), links, offset,
      nextOffset: end < text.length ? end : null, source: 'external_untrusted' };
  }
  throw new Error('web_redirect_limit');
}

export function searchEndpoint(configured: string) {
  const url = new URL(configured);
  requireThat(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search,
    'invalid_search_endpoint');
  url.pathname = url.pathname.replace(/\/$/, '') + '/search';
  return url.href;
}

async function searchPublic(endpoint: string, query: string, limit: number, signal: AbortSignal) {
  const url = new URL(endpoint);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  // The deployment operator chooses this endpoint. Its redirects are never followed.
  const response = await readResponse(url, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  if (response.statusCode !== 200) {
    response.destroy();
    return { status: response.statusCode ?? 0, results: [], source: 'external_untrusted' };
  }
  const { results } = SearchResponse.parse(JSON.parse((await readBody(response)).toString('utf8')));
  const hits: { url: string; title: string; snippet: string }[] = [];
  for (const raw of results) {
    const hit = SearchHit.safeParse(raw);
    if (!hit.success) continue;
    const link = safeLink(hit.data.url);
    if (!link || hits.some(previous => previous.url === link)) continue;
    hits.push({ url: link, title: clean(hit.data.title).slice(0, 300), snippet: clean(hit.data.content ?? '').slice(0, 700) });
    if (hits.length === limit) break;
  }
  return { status: 200, results: hits, source: 'external_untrusted' };
}

export function registerPublicWeb(gate: Gate, search?: string) {
  registerBuiltin(gate, 'web.fetch', {
    version: 1,
    effects: ['web.read'],
    description: 'Read public HTTP(S) page text and links without launching Chrome. Follow nextOffset with the same URL for more text.',
    inputSchema: z.toJSONSchema(Fetch),
    parse: input => {
      const { url, offset } = Fetch.parse(input);
      return offset === undefined ? { url } : { url, offset };
    },
    target: args => String(args.url),
    execute: async (args, signal) => {
      const { url, offset = 0 } = Fetch.parse(args);
      return fetchPublic(url, offset, signal);
    },
  });
  if (!search) return;
  registerBuiltin(gate, 'web.search', {
    version: 1,
    effects: ['web.read'],
    description: 'Search the public web using the configured search service without launching Chrome. Returns source links and snippets.',
    inputSchema: z.toJSONSchema(Search),
    parse: input => {
      const { query, maxResults } = Search.parse(input);
      return maxResults === undefined ? { query } : { query, maxResults };
    },
    target: () => 'Public web search',
    execute: async (args, signal) => {
      const { query, maxResults = 6 } = Search.parse(args);
      return searchPublic(search, query, maxResults, signal);
    },
  });
}
