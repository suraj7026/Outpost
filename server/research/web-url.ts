import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { WebResearchError, webAbortable, webRequire } from './web-contracts.js';

export type WebResolver = (hostname: string) => Promise<readonly string[]>;
export const resolveWebHost: WebResolver = async hostname => (await lookup(hostname, { all: true })).map(item => item.address);

function parseIPv6Groups(address: string): number[] | null {
  if (address.includes('.') || address.includes('%')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/** Conservative public-unicast filter. URL parsing first normalizes octal/hex/integer IPv4.
 * IPv6 transition/embedded IPv4 and IANA special-purpose allocations (RFC 6890 / RFC 9637)
 * are deliberately refused while allowing global unicast blocks like 2001:4860::/32 (Google).
 */
export function isPublicWebAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 88 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0));
  }
  if (isIP(address) !== 6) return false;
  const groups = parseIPv6Groups(address);
  if (!groups) return false;
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  // Must be within Global Unicast 2000::/3 (0x2000..0x3fff).
  if ((g0 & 0xe000) !== 0x2000) return false;
  // Reject 2001:0000::/23 (IETF Protocol Assignments: Teredo 2001::/32, Benchmarking 2001:2::/48,
  // AMT 2001:3::/32, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28, etc.).
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return false;
  // Reject 2001:0db8::/32 (Documentation, RFC 3849).
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  // Reject 2002::/16 (6to4 embeds arbitrary IPv4 addresses, RFC 3056).
  if (g0 === 0x2002) return false;
  // Reject 3fff::/16 (Documentation 3fff::/20 RFC 9637 and unassigned adjacent space).
  if (g0 === 0x3fff) return false;
  return true;
}

export function canonicalWebUrl(raw: string): string {
  webRequire(typeof raw === 'string' && raw.length <= 2048 && !/[\s\\\u0000-\u001f\u007f]/.test(raw), 'unsafe_url');
  let url: URL;
  try { url = new URL(raw); } catch { throw new WebResearchError('unsafe_url'); }
  webRequire(url.protocol === 'https:' || url.protocol === 'http:', 'unsafe_url');
  // No opaque credential guessing: query strings and fragments are not accepted in this slice.
  webRequire(!url.username && !url.password && !raw.includes('?') && !raw.includes('#'), 'unsafe_url');
  webRequire(!url.port || url.port === '80' || url.port === '443', 'unsafe_url');
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { throw new WebResearchError('unsafe_url'); }
  webRequire(!/%[0-9a-f]{2}/i.test(path) && !/(?:token|secret|password|passwd|api[-_]?key|authorization|bearer|credential|signature)[=:/_-]/i.test(path), 'unsafe_url');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  webRequire(host.length > 0 && (isIP(host) !== 0 || host.includes('.')), 'unsafe_url');
  webRequire(!/(^|\.)(localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(host), 'unsafe_url');
  webRequire(!isIP(host) || isPublicWebAddress(host), 'unsafe_url');
  url.hostname = isIP(host) === 6 ? `[${host}]` : host;
  return url.href;
}

export async function validateWebTarget(raw: string, resolver: WebResolver, signal: AbortSignal): Promise<string> {
  const canonical = canonicalWebUrl(raw);
  const host = new URL(canonical).hostname.replace(/^\[|\]$/g, '');
  webRequire(!signal.aborted, 'cancelled');
  let addresses: readonly string[];
  try { addresses = isIP(host) ? [host] : await webAbortable(resolver(host), signal); } catch { throw new WebResearchError(signal.aborted ? 'cancelled' : 'target_resolution_failed'); }
  webRequire(!signal.aborted, 'cancelled');
  webRequire(addresses.length > 0 && addresses.every(isPublicWebAddress), 'unsafe_url');
  return canonical;
}
