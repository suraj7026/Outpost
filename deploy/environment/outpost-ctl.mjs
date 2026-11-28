#!/opt/outpost-native/runtimes/node/bin/node
/**
 * outpost-ctl — Server-side atomic updater for native Outpost installations.
 *
 * Single codepath for in-app pushes (via systemd socket activation), SSH CLI deploys,
 * rollbacks, and health checks. Zero external dependencies (Node 24 stdlib only).
 */
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, closeSync, constants as fsConstants, copyFileSync, createReadStream, existsSync,
  fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import http from 'node:http';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const RELEASE_ID_RE = /^host-[a-f0-9]{20}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 100_000;
const MAX_TAR_META_BYTES = 1024 * 1024;
const MAX_HISTORY_BYTES = 1024 * 1024;
const RETAIN_RELEASES = 3;
const BUSY_ACTIVE_STATES = new Set(['active', 'activating', 'reloading', 'deactivating']);

export const CHROME_MANAGED_POLICY = Object.freeze({
  URLBlocklist: [
    'file://*',
    'chrome://*',
    'chrome-extension://*',
    'devtools://*',
    'view-source:*',
    'javascript:*',
  ],
  URLAllowlist: [
    'chrome://new-tab-page',
    'chrome://newtab',
    'chrome://new-tab-page-third-party',
    'chrome://theme',
    'chrome://favicon2',
    'chrome://image',
  ],
  BrowserSignin: 0,
  PasswordManagerEnabled: false,
});

export const DEFAULT_PATHS = Object.freeze({
  prefix: '/opt/outpost-native',
  configDir: '/etc/outpost-native',
  dataDir: '/var/lib/outpost-native',
  runDir: '/run/outpost-updater',
  unitDir: '/etc/systemd/system',
  ctlBin: '/usr/local/bin/outpost-ctl',
  chromePolicyDir: '/etc/opt/chrome/policies/managed',
});

export function defaultExec(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: options.timeout ?? 60_000,
    env: options.env ?? { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LANG: 'C.UTF-8' },
    input: options.input,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (options.check !== false && result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 600);
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

export function defaultHttpRequest({ method = 'GET', port, path, headers = {}, body, timeoutMs = 3000 }) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers, timeout: timeoutMs },
      res => {
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size <= 512 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-JSON body */ }
          resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => { req.destroy(new Error(`HTTP timeout on ${method} :${port}${path}`)); });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function writeAllSync(fd, buffer, length = buffer.length) {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, buffer, offset, length - offset);
    if (written <= 0) throw new Error('Short write while persisting file');
    offset += written;
  }
}

export function atomicWriteFile(filePath, content, mode = 0o644, { gid = null, uid = null } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode);
  try {
    fchmodSync(fd, mode);
    if (uid !== null || gid !== null) {
      fchownSync(fd, uid ?? -1, gid ?? -1);
    }
    writeAllSync(fd, data);
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    rmSync(temp, { force: true });
    throw err;
  }
  closeSync(fd);
  renameSync(temp, filePath);
}

export function atomicSymlink(linkPath, target) {
  const temp = `${linkPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try { unlinkSync(temp); } catch { /* ignore */ }
  symlinkSync(target, temp);
  renameSync(temp, linkPath);
}

function readRegularFileSync(filePath, maxBytes = 2 * 1024 * 1024) {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error(`Expected regular file: ${basename(filePath)}`);
    }
    if (info.size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): ${basename(filePath)}`);
    }
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(4096, info.size || 4096)));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): ${basename(filePath)}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

function assertNoSymlinkChain(baseDir, leafDir) {
  const baseAbs = resolve(baseDir);
  const leafAbs = resolve(leafDir);
  const baseStat = lstatSync(baseAbs);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new Error('Update directory is not a regular directory');
  }
  const rel = relative(baseAbs, leafAbs);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error('Untrusted staging path escapes update directory');
  }
  if (!rel || rel === '.') return;
  let cur = baseAbs;
  for (const segment of rel.split(sep)) {
    if (!segment || segment === '.') continue;
    cur = join(cur, segment);
    const st = lstatSync(cur);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`Unsafe symlink or non-directory component in staging path: ${segment}`);
    }
  }
}

/**
 * Copy a file from an unprivileged staging directory into a root-owned private location
 * from a single O_NOFOLLOW file descriptor (preventing symlink, hardlink, FIFO, and size-bomb TOCTOU).
 */
export function copyUntrustedRegularFile(srcPath, destPath, maxBytes, ancestorBaseDir = null) {
  if (ancestorBaseDir) {
    assertNoSymlinkChain(ancestorBaseDir, dirname(srcPath));
  }
  const inFd = openSync(srcPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let outFd = -1;
  try {
    const info = fstatSync(inFd);
    if (!info.isFile()) {
      throw new Error(`Refusing non-regular file in staging directory: ${basename(srcPath)}`);
    }
    if (info.nlink !== 1) {
      throw new Error(`Refusing hardlinked file in staging directory (nlink=${info.nlink}): ${basename(srcPath)}`);
    }
    if (info.size <= 0 || info.size > maxBytes) {
      throw new Error(`Staged file size out of bounds (${info.size} bytes): ${basename(srcPath)}`);
    }
    outFd = openSync(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      const n = readSync(inFd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Staged file exceeded maximum size (${maxBytes} bytes) during copy: ${basename(srcPath)}`);
      }
      hash.update(chunk.subarray(0, n));
      writeAllSync(outFd, chunk, n);
    }
    if (total === 0) {
      throw new Error(`Staged file is empty: ${basename(srcPath)}`);
    }
    fsyncSync(outFd);
    return { size: total, sha256: hash.digest('hex') };
  } catch (err) {
    if (outFd >= 0) {
      try { closeSync(outFd); } catch { /* ignore */ }
      outFd = -1;
    }
    rmSync(destPath, { force: true });
    throw err;
  } finally {
    if (outFd >= 0) {
      try { closeSync(outFd); } catch { /* ignore */ }
    }
    try { closeSync(inFd); } catch { /* ignore */ }
  }
}

export function readEnvFile(filePath) {
  const result = {};
  if (!existsSync(filePath)) return result;
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

export function readEnvPort(filePath, varName, fallback) {
  const raw = readEnvFile(filePath)[varName];
  if (raw && /^\d{1,5}$/.test(raw)) {
    const port = Number(raw);
    if (port >= 1 && port <= 65535) return port;
  }
  return fallback;
}

export function sha256File(filePath) {
  const fd = openSync(filePath, fsConstants.O_RDONLY);
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(65536);
    while (true) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

export function readPublisherKey(configDir) {
  const pubPath = join(configDir, 'publisher.pub');
  if (existsSync(pubPath)) {
    const raw = readRegularFileSync(pubPath, 16384).toString('utf8').trim();
    if (!raw) throw new Error('Empty publisher.pub');
    if (raw.startsWith('{')) {
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw new Error('Invalid JSON in publisher.pub'); }
      if (typeof parsed.publisherPublicKey === 'string' && parsed.publisherPublicKey) return parsed.publisherPublicKey;
      throw new Error('Invalid JSON in publisher.pub');
    }
    return raw;
  }
  const legacyPath = join(configDir, 'auto-update.json');
  if (existsSync(legacyPath)) {
    let parsed;
    try { parsed = JSON.parse(readRegularFileSync(legacyPath, 65536).toString('utf8')); } catch { throw new Error('Invalid JSON in auto-update.json'); }
    if (typeof parsed.publisherPublicKey === 'string' && parsed.publisherPublicKey) return parsed.publisherPublicKey;
  }
  return null;
}

export function verifySignedRelease(metadata, tarballPath, expectedPublisherKey) {
  if (!metadata || typeof metadata !== 'object') throw new Error('Missing release metadata');
  const auth = metadata.authorization;
  if (!auth || typeof auth !== 'object') throw new Error('Release metadata has no publisher signature');
  if (!expectedPublisherKey) throw new Error('No publisher public key configured in /etc/outpost-native/publisher.pub');
  if (auth.publisherPublicKey !== expectedPublisherKey) {
    throw new Error('Release publisher key does not match server /etc/outpost-native/publisher.pub');
  }
  const payloadBytes = Buffer.from(String(auth.payload ?? ''), 'base64');
  const sigBytes = Buffer.from(String(auth.signature ?? ''), 'base64');
  const rawKey = Buffer.from(expectedPublisherKey, 'base64');
  if (rawKey.length !== 32 || sigBytes.length !== 64 || payloadBytes.length === 0) {
    throw new Error('Invalid Ed25519 signature or key format');
  }
  const pubKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, payloadBytes, pubKey, sigBytes)) {
    throw new Error('Release Ed25519 publisher signature verification failed');
  }
  let signed;
  try {
    signed = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    throw new Error('Signed release authorization payload is not valid JSON');
  }
  const tarInfo = lstatSync(tarballPath);
  if (!tarInfo.isFile()) {
    throw new Error('Release archive is not a regular file');
  }
  const actualSize = tarInfo.size;
  if (actualSize <= 0 || actualSize > MAX_ARCHIVE_BYTES) {
    throw new Error(`Release archive size out of bounds (${actualSize} bytes)`);
  }
  const actualSha = sha256File(tarballPath);
  if (signed.size !== actualSize || signed.sha256 !== actualSha) {
    throw new Error(`Release archive checksum mismatch (expected ${signed.sha256}, got ${actualSha})`);
  }
  if (!signed.manifest || typeof signed.manifest.id !== 'string' || !RELEASE_ID_RE.test(signed.manifest.id)) {
    throw new Error('Signed release manifest has invalid id');
  }
  return signed;
}

function parseTarNumber(buf, offset, length) {
  if ((buf[offset] & 0x80) !== 0) {
    let value = 0n;
    for (let i = offset + 1; i < offset + length; i++) {
      value = (value << 8n) | BigInt(buf[i]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Tar header integer overflow');
    }
    return Number(value);
  }
  const raw = buf.subarray(offset, offset + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: ${raw}`);
  }
  return parseInt(raw, 8);
}

function verifyTarChecksum(header) {
  const expected = parseTarNumber(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i];
    unsignedSum += b;
    signedSum += b < 128 ? b : b - 256;
  }
  return expected === unsignedSum || expected === signedSum;
}

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(buf) {
  const records = {};
  let pos = 0;
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos);
    if (spaceIdx === -1) throw new Error('Malformed PAX header record');
    const lenStr = buf.subarray(pos, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) throw new Error('Malformed PAX header length');
    const recLen = Number(lenStr);
    if (recLen < 4 || pos + recLen > buf.length) throw new Error('Malformed PAX header bounds');
    const body = buf.subarray(spaceIdx + 1, pos + recLen - 1).toString('utf8');
    const eqIdx = body.indexOf('=');
    if (eqIdx > 0) {
      const key = body.slice(0, eqIdx);
      const value = body.slice(eqIdx + 1);
      if (key.startsWith('GNU.sparse')) {
        throw new Error('GNU sparse tar entries are forbidden');
      }
      records[key] = value;
    }
    pos += recLen;
  }
  return records;
}

function normalizeAndValidateTarPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('Archive entry has empty path');
  }
  if (raw.startsWith('/') || raw.includes('\\') || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`Unsafe archive entry path: ${raw}`);
  }
  const stripped = raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!stripped || stripped === '.') return null;
  const parts = stripped.split('/');
  if (parts.some(p => p === '..' || p === '')) {
    throw new Error(`Archive path traversal or empty segment rejected: ${raw}`);
  }
  const norm = posix.normalize(stripped);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    throw new Error(`Unsafe normalized archive path: ${raw}`);
  }
  return norm;
}

function ensureSafeChildDir(rootDir, relDir) {
  if (!relDir || relDir === '.') return rootDir;
  let cur = rootDir;
  for (const part of relDir.split('/')) {
    cur = join(cur, part);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse non-directory or symlink during extraction: ${part}`);
      }
    } else {
      mkdirSync(cur, { mode: 0o755 });
    }
  }
  return cur;
}

async function walkTarGz(tarballPath, {
  maxArchiveBytes = MAX_ARCHIVE_BYTES,
  maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES,
  maxEntries = MAX_ARCHIVE_ENTRIES,
  extractTo = null,
} = {}) {
  const tarInfo = lstatSync(tarballPath);
  if (!tarInfo.isFile()) throw new Error('Release archive is not a regular file');
  if (tarInfo.size <= 0 || tarInfo.size > maxArchiveBytes) {
    throw new Error(`Release archive size out of bounds (${tarInfo.size} bytes)`);
  }

  const maxDecompressedStream = maxUncompressedBytes + 128 * 1024 * 1024;
  let totalStreamBytes = 0;
  let totalFileBytes = 0;
  let entryCount = 0;
  let zeroBlocks = 0;
  let eof = false;

  const seenEntries = new Set();
  const dirPaths = new Set();
  const implicitDirs = new Set();
  const fileOrSymlinkPaths = new Set();

  let state = 'HEADER'; // 'HEADER' | 'DATA' | 'META' | 'PAD'
  let remaining = 512;
  let pendingPad = 0;
  let headerBuf = Buffer.allocUnsafe(512);
  let headerOffset = 0;

  let metaType = '';
  let metaChunks = [];
  let paxGlobal = {};
  let paxNext = null;
  let gnuLongName = null;
  let gnuLongLink = null;

  let currentOutFd = -1;

  const closeCurrentOut = () => {
    if (currentOutFd >= 0) {
      closeSync(currentOutFd);
      currentOutFd = -1;
    }
  };

  function checkNoAncestorConflict(normPath) {
    let parent = posix.dirname(normPath);
    while (parent && parent !== '.') {
      if (fileOrSymlinkPaths.has(parent)) {
        throw new Error(`Archive parent file/symlink conflict: ${parent} vs ${normPath}`);
      }
      implicitDirs.add(parent);
      parent = posix.dirname(parent);
    }
  }

  function processHeader(header) {
    if (isZeroBlock(header)) {
      zeroBlocks++;
      if (zeroBlocks >= 2) eof = true;
      return;
    }
    zeroBlocks = 0;
    if (!verifyTarChecksum(header)) {
      throw new Error('Corrupt tar header checksum');
    }
    const rawType = String.fromCharCode(header[156]);
    const typeflag = rawType === '\0' ? '0' : rawType;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const magic = header.subarray(257, 263).toString('ascii');
    const rawPrefix = magic.startsWith('ustar')
      ? header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
      : '';
    const rawLinkname = header.subarray(157, 257).toString('utf8').replace(/\0.*$/, '');
    const mode = parseTarNumber(header, 100, 8);
    let size = parseTarNumber(header, 124, 12);

    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
      if (size > MAX_TAR_META_BYTES) {
        throw new Error(`Tar metadata header exceeds limit (${size} bytes)`);
      }
      metaType = typeflag;
      metaChunks = [];
      pendingPad = (512 - (size % 512)) % 512;
      if (size === 0) {
        finalizeMeta();
        if (pendingPad > 0) { state = 'PAD'; remaining = pendingPad; pendingPad = 0; }
      } else {
        state = 'META';
        remaining = size;
      }
      return;
    }

    const pax = paxNext ? { ...paxGlobal, ...paxNext } : paxGlobal;
    paxNext = null;

    let name = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    if (gnuLongName !== null) { name = gnuLongName; gnuLongName = null; }
    if (typeof pax.path === 'string') name = pax.path;

    let linkname = rawLinkname;
    if (gnuLongLink !== null) { linkname = gnuLongLink; gnuLongLink = null; }
    if (typeof pax.linkpath === 'string') linkname = pax.linkpath;

    if (typeof pax.size === 'string') {
      if (!/^\d+$/.test(pax.size)) throw new Error('Invalid PAX size attribute');
      size = Number(pax.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('PAX size out of range');
    }

    if (typeflag !== '0' && typeflag !== '5' && typeflag !== '2') {
      throw new Error(`Unsafe or unsupported tar member type '${typeflag}' for ${name}`);
    }

    const norm = normalizeAndValidateTarPath(name);
    if (norm === null) {
      if (typeflag !== '5') {
        throw new Error(`Non-directory archive root entry rejected: ${name}`);
      }
      pendingPad = (512 - (size % 512)) % 512;
      if (size > 0) { state = 'DATA'; remaining = size; }
      else if (pendingPad > 0) { state = 'PAD'; remaining = pendingPad; pendingPad = 0; }
      return;
    }

    entryCount++;
    if (entryCount > maxEntries) {
      throw new Error(`Release archive exceeds entry limit (${entryCount} > ${maxEntries})`);
    }

    if (typeflag === '5') {
      if (fileOrSymlinkPaths.has(norm)) {
        throw new Error(`Archive directory conflicts with file/symlink: ${norm}`);
      }
      checkNoAncestorConflict(norm);
      dirPaths.add(norm);
      if (extractTo) {
        ensureSafeChildDir(extractTo, norm);
      }
      if (size !== 0) throw new Error(`Directory tar entry has non-zero size: ${norm}`);
      return;
    }

    if (typeflag === '2') {
      if (size !== 0) throw new Error(`Symlink tar entry has non-zero size: ${norm}`);
      if (!norm.startsWith('node_modules/')) {
        throw new Error(`Archive symlink outside node_modules/ rejected: ${norm}`);
      }
      if (!linkname || linkname.startsWith('/') || linkname.includes('\\') || /[\x00-\x1f\x7f]/.test(linkname)) {
        throw new Error(`Unsafe archive symlink target for ${norm}: ${linkname}`);
      }
      const target = posix.normalize(posix.join(posix.dirname(norm), linkname));
      if (!target || target === '..' || target.startsWith('../') || !target.startsWith('node_modules/')) {
        throw new Error(`Archive symlink escapes node_modules/: ${norm} -> ${linkname}`);
      }
      if (seenEntries.has(norm) || dirPaths.has(norm) || implicitDirs.has(norm)) {
        throw new Error(`Duplicate or conflicting archive entry: ${norm}`);
      }
      checkNoAncestorConflict(norm);
      seenEntries.add(norm);
      fileOrSymlinkPaths.add(norm);
      if (extractTo) {
        const parentRel = posix.dirname(norm);
        const parentAbs = ensureSafeChildDir(extractTo, parentRel);
        const dest = join(parentAbs, posix.basename(norm));
        symlinkSync(linkname, dest);
      }
      return;
    }

    // typeflag === '0' (regular file)
    if (seenEntries.has(norm) || dirPaths.has(norm) || implicitDirs.has(norm)) {
      throw new Error(`Duplicate or conflicting archive entry: ${norm}`);
    }
    checkNoAncestorConflict(norm);
    seenEntries.add(norm);
    fileOrSymlinkPaths.add(norm);
    totalFileBytes += size;
    if (totalFileBytes > maxUncompressedBytes) {
      throw new Error(`Release archive exceeds uncompressed size limit (${totalFileBytes} > ${maxUncompressedBytes})`);
    }

    if (extractTo) {
      const parentRel = posix.dirname(norm);
      const parentAbs = ensureSafeChildDir(extractTo, parentRel === '.' ? '' : parentRel);
      const dest = join(parentAbs, posix.basename(norm));
      const safeMode = (mode & 0o100) ? 0o755 : 0o644;
      currentOutFd = openSync(dest, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, safeMode);
      fchmodSync(currentOutFd, safeMode);
    }

    pendingPad = (512 - (size % 512)) % 512;
    if (size === 0) {
      closeCurrentOut();
      if (pendingPad > 0) { state = 'PAD'; remaining = pendingPad; pendingPad = 0; }
    } else {
      state = 'DATA';
      remaining = size;
    }
  }

  function finalizeMeta() {
    const raw = Buffer.concat(metaChunks);
    metaChunks = [];
    if (metaType === 'x') {
      paxNext = { ...(paxNext ?? {}), ...parsePaxRecords(raw) };
    } else if (metaType === 'g') {
      paxGlobal = { ...paxGlobal, ...parsePaxRecords(raw) };
    } else if (metaType === 'L') {
      gnuLongName = raw.toString('utf8').replace(/\0+$/, '');
    } else if (metaType === 'K') {
      gnuLongLink = raw.toString('utf8').replace(/\0+$/, '');
    }
    metaType = '';
  }

  function consumeChunk(chunk) {
    totalStreamBytes += chunk.length;
    if (totalStreamBytes > maxDecompressedStream) {
      throw new Error(`Release archive exceeds decompressed stream limit (${maxDecompressedStream} bytes)`);
    }
    let pos = 0;
    while (pos < chunk.length && !eof) {
      if (state === 'HEADER') {
        const take = Math.min(remaining, chunk.length - pos);
        chunk.copy(headerBuf, headerOffset, pos, pos + take);
        headerOffset += take;
        remaining -= take;
        pos += take;
        if (remaining === 0) {
          headerOffset = 0;
          remaining = 512;
          processHeader(headerBuf);
        }
      } else if (state === 'META') {
        const take = Math.min(remaining, chunk.length - pos);
        metaChunks.push(Buffer.from(chunk.subarray(pos, pos + take)));
        remaining -= take;
        pos += take;
        if (remaining === 0) {
          finalizeMeta();
          if (pendingPad > 0) {
            state = 'PAD';
            remaining = pendingPad;
            pendingPad = 0;
          } else {
            state = 'HEADER';
            remaining = 512;
          }
        }
      } else if (state === 'DATA') {
        const take = Math.min(remaining, chunk.length - pos);
        if (currentOutFd >= 0) {
          writeAllSync(currentOutFd, chunk.subarray(pos, pos + take), take);
        }
        remaining -= take;
        pos += take;
        if (remaining === 0) {
          closeCurrentOut();
          if (pendingPad > 0) {
            state = 'PAD';
            remaining = pendingPad;
            pendingPad = 0;
          } else {
            state = 'HEADER';
            remaining = 512;
          }
        }
      } else if (state === 'PAD') {
        const take = Math.min(remaining, chunk.length - pos);
        remaining -= take;
        pos += take;
        if (remaining === 0) {
          state = 'HEADER';
          remaining = 512;
        }
      }
    }
  }

  await new Promise((resolvePromise, rejectPromise) => {
    const fileStream = createReadStream(tarballPath);
    const gunzip = createGunzip();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      closeCurrentOut();
      fileStream.destroy();
      gunzip.destroy();
      rejectPromise(err);
    };
    fileStream.on('error', fail);
    gunzip.on('error', fail);
    gunzip.on('data', (chunk) => {
      try {
        consumeChunk(chunk);
      } catch (err) {
        fail(err);
      }
    });
    gunzip.on('end', () => {
      if (settled) return;
      closeCurrentOut();
      try {
        if (state !== 'HEADER' || headerOffset !== 0) {
          throw new Error('Release archive ended mid-entry (truncated tar stream)');
        }
        if (entryCount === 0) {
          throw new Error('Release archive is empty');
        }
        settled = true;
        resolvePromise();
      } catch (err) {
        settled = true;
        rejectPromise(err);
      }
    });
    fileStream.pipe(gunzip);
  });

  return { entryCount, totalFileBytes };
}

export async function validateTarballEntries(tarballPath, options = {}) {
  return walkTarGz(tarballPath, { ...options, extractTo: null });
}

export async function extractValidatedTarball(tarballPath, stagingDir, options = {}) {
  await walkTarGz(tarballPath, { ...options, extractTo: null });
  return walkTarGz(tarballPath, { ...options, extractTo: stagingDir });
}

export function renderServiceUnits({ prefix, configDir, dataDir, fullControl = false, useCompiled = true, browser = false }) {
  const current = join(prefix, 'current');
  const nodeBin = join(prefix, 'runtimes/node/bin/node');
  const nodePath = join(prefix, 'runtimes/node/bin');
  const incomingDir = join(dataDir, 'update/incoming');
  const runDir = '/run/outpost-updater';
  const entry = (rel) => useCompiled
    ? `${nodeBin} ${current}/${rel}`
    : `${nodeBin} --import tsx ${current}/${rel.replace(/\.js$/, '.ts')}`;

  const worker = [
    '[Unit]',
    'Description=Outpost native worker',
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=120',
    'StartLimitBurst=5',
    '[Service]',
    'Type=simple',
    'User=outpost-pi',
    'Group=outpost-pi',
    'SupplementaryGroups=outpost-workspaces',
    'UMask=0007',
    `WorkingDirectory=${current}`,
    `EnvironmentFile=${configDir}/worker.env`,
    `Environment="PATH=${nodePath}:/usr/bin:/bin" "HOME=${dataDir}/worker"`,
    `ExecStart=${entry('server/pi-worker/main.js')}`,
    'Restart=on-failure',
    'RestartSec=3',
    'TimeoutStopSec=30',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    `ReadWritePaths=${dataDir}/worker ${dataDir}/workspaces`,
    'TasksMax=512',
    'LimitNOFILE=8192',
    'MemoryHigh=30%',
    'MemoryMax=40%',
    'CPUQuota=200%',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');

  const coordDeps = 'outpost-native-worker.service' + (fullControl ? ' outpost-native-host.service' : '');
  const coordinator = [
    '[Unit]',
    'Description=Outpost native coordinator',
    'After=network-online.target',
    'Wants=network-online.target',
    `After=${coordDeps}`,
    `Requires=${coordDeps}`,
    'StartLimitIntervalSec=120',
    'StartLimitBurst=5',
    '[Service]',
    'Type=simple',
    'User=outpost-coord',
    'Group=outpost-coord',
    'SupplementaryGroups=outpost-workspaces',
    'UMask=0007',
    `WorkingDirectory=${current}`,
    `EnvironmentFile=${configDir}/coordinator.env`,
    `Environment="PATH=${nodePath}:/usr/bin:/bin" "HOME=${dataDir}/coordinator"`,
    `ExecStart=${entry('server/main.js')}`,
    'Restart=on-failure',
    'RestartSec=3',
    'TimeoutStopSec=30',
    browser ? 'NoNewPrivileges=no' : 'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    `ReadWritePaths=${dataDir}/coordinator ${dataDir}/workspaces ${incomingDir} ${runDir}`,
    'TasksMax=512',
    'LimitNOFILE=8192',
    'MemoryHigh=30%',
    'MemoryMax=40%',
    'CPUQuota=200%',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');

  const units = {
    'outpost-native-worker.service': worker,
    'outpost-native-coordinator.service': coordinator,
  };
  if (fullControl) {
    units['outpost-native-host.service'] = [
      '[Unit]',
      'Description=Outpost full server control',
      'After=network-online.target',
      'Wants=network-online.target',
      'StartLimitIntervalSec=120',
      'StartLimitBurst=5',
      '[Service]',
      'Type=simple',
      'User=root',
      'Group=root',
      'UMask=0077',
      'WorkingDirectory=/',
      `EnvironmentFile=${configDir}/host.env`,
      `ExecStart=${nodeBin} ${current}/deploy/agent/host-executor.mjs`,
      'Restart=on-failure',
      'RestartSec=3',
      'TimeoutStopSec=30',
      'KillMode=control-group',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n');
  }
  return units;
}

export function renderUpdaterUnits({ ctlBin = DEFAULT_PATHS.ctlBin, runDir = DEFAULT_PATHS.runDir } = {}) {
  return {
    'outpost-updater.socket': [
      '[Unit]',
      'Description=Outpost server updater control socket',
      '[Socket]',
      `ListenStream=${runDir}/control.sock`,
      'SocketUser=root',
      'SocketGroup=outpost-coord',
      'SocketMode=0660',
      'DirectoryMode=0755',
      'Accept=yes',
      '[Install]',
      'WantedBy=sockets.target',
      '',
    ].join('\n'),
    'outpost-updater@.service': [
      '[Unit]',
      'Description=Outpost server updater trigger handler',
      '[Service]',
      'Type=oneshot',
      'User=root',
      'Group=root',
      'StandardInput=socket',
      'StandardOutput=socket',
      `ExecStart=${ctlBin} trigger`,
      'TimeoutStartSec=15',
      '',
    ].join('\n'),
    'outpost-update.service': [
      '[Unit]',
      'Description=Outpost server release update',
      'After=network-online.target',
      '[Service]',
      'Type=oneshot',
      'User=root',
      'Group=root',
      `ExecStart=${ctlBin} apply --from-incoming`,
      'TimeoutStartSec=900',
      'KillMode=control-group',
      '',
    ].join('\n'),
    'outpost-rollback.service': [
      '[Unit]',
      'Description=Outpost server release rollback',
      '[Service]',
      'Type=oneshot',
      'User=root',
      'Group=root',
      `ExecStart=${ctlBin} rollback`,
      'TimeoutStartSec=300',
      'KillMode=control-group',
      '',
    ].join('\n'),
  };
}

function findPython3() {
  for (const candidate of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'python3';
}

const FLOCK_HOLD_SCRIPT = [
  'import fcntl, os, stat, sys',
  'path = sys.argv[1]',
  'fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)',
  'info = os.fstat(fd)',
  'if not stat.S_ISREG(info.st_mode):',
  '    os.close(fd)',
  '    sys.exit(3)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError:',
  '    os.close(fd)',
  '    sys.exit(2)',
  'os.ftruncate(fd, 0)',
  'os.write(fd, f"{os.getppid()}\\n".encode())',
  'sys.stdout.write("LOCKED\\n")',
  'sys.stdout.flush()',
  'try:',
  '    sys.stdin.read()',
  'finally:',
  '    os.close(fd)',
].join('\n');

const FLOCK_PROBE_SCRIPT = [
  'import fcntl, os, stat, sys',
  'path = sys.argv[1]',
  'try:',
  '    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)',
  'except FileNotFoundError:',
  '    sys.exit(0)',
  'info = os.fstat(fd)',
  'if not stat.S_ISREG(info.st_mode):',
  '    os.close(fd)',
  '    sys.exit(0)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError:',
  '    os.close(fd)',
  '    sys.exit(2)',
  'os.close(fd)',
  'sys.exit(0)',
].join('\n');

function sanitizeLogText(text) {
  return String(text ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
}

function sanitizePublicError(error) {
  if (error instanceof SyntaxError) {
    return 'Malformed JSON input';
  }
  const raw = error instanceof Error ? error.message : String(error);
  if (/Unexpected token|is not valid JSON|JSON\.parse/i.test(raw)) {
    return 'Malformed JSON input';
  }
  return sanitizeLogText(raw).slice(0, 600);
}

function parseJsonSafe(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Malformed JSON in ${label}`);
  }
}

export function createController(options = {}) {
  const paths = { ...DEFAULT_PATHS, ...options.paths };
  const exec = options.exec ?? defaultExec;
  const httpRequest = options.httpRequest ?? defaultHttpRequest;
  const sleep = options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());
  const requireRoot = options.requireRoot ?? true;
  const chownRoot = options.chownRoot ?? (requireRoot && typeof process.getuid === 'function' && process.getuid() === 0);
  const hostRoot = options.hostRoot ?? '/';
  const verifyHost = options.verifyHost ?? (requireRoot && process.platform === 'linux');
  const healthTimeoutMs = options.healthTimeoutMs ?? 30_000;
  const stableWindowMs = options.stableWindowMs ?? 3_000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 15_000;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES;
  const maxArchiveBytes = options.maxArchiveBytes ?? MAX_ARCHIVE_BYTES;
  const maxArchiveEntries = options.maxArchiveEntries ?? MAX_ARCHIVE_ENTRIES;

  const updateDir = join(paths.dataDir, 'update');
  const incomingDir = join(updateDir, 'incoming');
  const statusPath = join(updateDir, 'status.json');
  const historyPath = join(updateDir, 'history.log');
  const lockPath = join(paths.runDir, 'update.lock');
  const releasesDir = join(paths.prefix, 'releases');
  const runtimesDir = join(paths.prefix, 'runtimes');
  const currentLink = join(paths.prefix, 'current');
  const previousLink = join(paths.prefix, 'previous');
  const pythonBin = options.pythonBin ?? findPython3();

  let cachedCoordIds = undefined;
  function resolveCoordIds() {
    if (cachedCoordIds !== undefined) return cachedCoordIds;
    if (!chownRoot) {
      cachedCoordIds = null;
      return null;
    }
    try {
      const uidRes = exec('/usr/bin/id', ['-u', 'outpost-coord'], { check: false, timeout: 5000 });
      const gidRes = exec('/usr/bin/id', ['-g', 'outpost-coord'], { check: false, timeout: 5000 });
      const uid = Number(String(uidRes.stdout ?? '').trim());
      const gid = Number(String(gidRes.stdout ?? '').trim());
      if (uidRes.status === 0 && gidRes.status === 0 && Number.isInteger(uid) && Number.isInteger(gid)) {
        cachedCoordIds = { uid, gid };
        return cachedCoordIds;
      }
    } catch { /* ignore */ }
    cachedCoordIds = null;
    return null;
  }

  function ensureUpdateDirs() {
    mkdirSync(updateDir, { recursive: true, mode: 0o750 });
    const st = lstatSync(updateDir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error('Update directory is not a regular directory');
    }
    chmodSync(updateDir, 0o750);
    const ids = resolveCoordIds();
    if (chownRoot && ids) {
      exec('/bin/chown', ['root:outpost-coord', updateDir], { timeout: 5000 });
    }
    if (!existsSync(incomingDir)) {
      mkdirSync(incomingDir, { mode: 0o750 });
    }
    const incStat = lstatSync(incomingDir);
    if (!incStat.isDirectory() || incStat.isSymbolicLink()) {
      throw new Error('Update incoming directory is not a regular directory');
    }
    chmodSync(incomingDir, 0o750);
    if (chownRoot && ids) {
      exec('/bin/chown', ['outpost-coord:outpost-coord', incomingDir], { timeout: 5000 });
    }
  }

  function log(message) {
    const clean = sanitizeLogText(message);
    const line = `[${new Date(now()).toISOString()}] ${clean}\n`;
    const lineBytes = Buffer.from(line, 'utf8');
    try {
      mkdirSync(updateDir, { recursive: true, mode: 0o750 });
      const dirInfo = lstatSync(updateDir);
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
        throw new Error('Unsafe update directory');
      }
      const ids = resolveCoordIds();
      const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW;
      let fd = openSync(historyPath, openFlags, 0o640);
      try {
        let info = fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || (chownRoot && info.uid !== 0)) {
          throw new Error('Unsafe history.log target');
        }
        if (info.size + lineBytes.length > MAX_HISTORY_BYTES) {
          closeSync(fd);
          fd = -1;
          const rotated = `${historyPath}.1`;
          if (existsSync(historyPath) && lstatSync(historyPath).isFile()) {
            renameSync(historyPath, rotated);
          }
          fd = openSync(historyPath, openFlags, 0o640);
          info = fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || (chownRoot && info.uid !== 0)) {
            throw new Error('Unsafe rotated history.log target');
          }
        }
        fchmodSync(fd, 0o640);
        if (chownRoot && ids) {
          fchownSync(fd, 0, ids.gid);
        }
        writeAllSync(fd, lineBytes);
      } finally {
        if (fd >= 0) closeSync(fd);
      }
    } catch { /* best-effort log; never follow symlinks or write unsafe targets */ }
    if (!options.quiet) process.stderr.write(line);
  }

  function readInstallation() {
    const p = join(paths.configDir, 'installation.json');
    if (!existsSync(p)) return {};
    try { return JSON.parse(readRegularFileSync(p, 65536).toString('utf8')); } catch { return {}; }
  }

  function currentReleaseId() {
    try {
      if (existsSync(currentLink)) return resolve(dirname(currentLink), readlinkSync(currentLink)).split('/').pop() ?? null;
    } catch { /* fallback below */ }
    const inst = readInstallation();
    return typeof inst.release === 'string' ? inst.release : null;
  }

  function previousReleaseId() {
    try {
      if (existsSync(previousLink)) return resolve(dirname(previousLink), readlinkSync(previousLink)).split('/').pop() ?? null;
    } catch { /* fallback below */ }
    const inst = readInstallation();
    return typeof inst.previousRelease === 'string' ? inst.previousRelease : null;
  }

  function activeUnits(installation = readInstallation()) {
    const units = ['outpost-native-worker.service', 'outpost-native-coordinator.service'];
    if (installation.fullControl || existsSync(join(paths.unitDir, 'outpost-native-host.service'))) {
      units.push('outpost-native-host.service');
    }
    return units;
  }

  function readStatus() {
    const current = currentReleaseId();
    const previous = previousReleaseId();
    let stored = null;
    if (existsSync(statusPath)) {
      try { stored = JSON.parse(readRegularFileSync(statusPath, 262144).toString('utf8')); } catch { stored = null; }
    }
    const releases = existsSync(releasesDir)
      ? readdirSync(releasesDir).filter(name => RELEASE_ID_RE.test(name)).sort()
      : [];
    return {
      schema: 2,
      state: stored?.state ?? 'idle',
      stage: stored?.stage ?? 'Idle',
      operationId: stored?.operationId ?? null,
      currentRelease: current,
      previousRelease: previous,
      targetRelease: stored?.targetRelease ?? null,
      startedAt: stored?.startedAt ?? null,
      updatedAt: stored?.updatedAt ?? null,
      finishedAt: stored?.finishedAt ?? null,
      error: stored?.error ?? null,
      logTail: stored?.logTail ?? null,
      releases,
      hostVerification: stored?.hostVerification ?? null,
    };
  }

  function writeStatus(patch) {
    mkdirSync(updateDir, { recursive: true, mode: 0o750 });
    const st = lstatSync(updateDir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error('Update directory is not a regular directory');
    }
    const ids = resolveCoordIds();
    const sanitizedPatch = { ...patch };
    if (typeof sanitizedPatch.error === 'string') {
      sanitizedPatch.error = sanitizePublicError(new Error(sanitizedPatch.error));
    }
    const next = {
      schema: 2,
      currentRelease: currentReleaseId(),
      previousRelease: previousReleaseId(),
      ...sanitizedPatch,
      updatedAt: now(),
    };
    atomicWriteFile(statusPath, JSON.stringify(next, null, 2) + '\n', 0o640, {
      uid: chownRoot ? 0 : null,
      gid: chownRoot && ids ? ids.gid : null,
    });
    return next;
  }

  function isLockHeld() {
    if (!existsSync(lockPath)) return false;
    const res = spawnSync(pythonBin, ['-I', '-B', '-S', '-c', FLOCK_PROBE_SCRIPT, lockPath], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return res.status === 2;
  }

  async function acquireLock() {
    mkdirSync(paths.runDir, { recursive: true, mode: 0o755 });
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(pythonBin, ['-I', '-B', '-S', '-c', FLOCK_HOLD_SCRIPT, lockPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';

      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        rejectPromise(err);
      };

      const timer = setTimeout(() => fail(new Error('Timed out acquiring update flock')), 5000);

      child.on('error', err => {
        clearTimeout(timer);
        fail(new Error(`Could not start update lock helper: ${err.message}`));
      });

      child.stderr.on('data', chunk => { stderrBuf += chunk.toString('utf8'); });

      child.stdout.on('data', chunk => {
        stdoutBuf += chunk.toString('utf8');
        if (!settled && stdoutBuf.includes('LOCKED\n')) {
          settled = true;
          clearTimeout(timer);
          let released = false;
          const release = () => {
            if (released) return Promise.resolve();
            released = true;
            return new Promise((done) => {
              if (child.exitCode !== null || child.signalCode !== null) {
                done();
                return;
              }
              const killTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
              }, 500);
              child.once('exit', () => {
                clearTimeout(killTimer);
                done();
              });
              try { child.stdin.end(); } catch { /* ignore */ }
            });
          };
          resolvePromise(release);
        }
      });

      child.on('exit', (code) => {
        clearTimeout(timer);
        if (settled) return;
        if (code === 2) {
          fail(new Error('Another update is already running (update.lock held)'));
        } else {
          fail(new Error(`Could not acquire update lock (exit ${code}${stderrBuf ? `: ${stderrBuf.trim().slice(0, 200)}` : ''})`));
        }
      });
    });
  }

  function readSymlinkTargetOrNull(linkPath) {
    try {
      if (lstatSync(linkPath).isSymbolicLink()) {
        return readlinkSync(linkPath);
      }
    } catch { /* ignore */ }
    return null;
  }

  function prepareSharedNode(stagingDir) {
    const pinsPath = join(stagingDir, 'deploy/environment/runtime-pins.json');
    if (!existsSync(pinsPath)) return null;
    const pins = parseJsonSafe(readRegularFileSync(pinsPath, 65536).toString('utf8'), 'runtime-pins.json');
    const version = pins.nodeVersion;
    const expectedSha = pins.nodeSha256;
    const nodeUrl = pins.nodeUrl;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return null;
    mkdirSync(runtimesDir, { recursive: true, mode: 0o755 });
    const sharedDir = join(runtimesDir, `node-${version}`);
    const nodeLink = join(runtimesDir, 'node');
    const previousTarget = readSymlinkTargetOrNull(nodeLink);
    if (!existsSync(join(sharedDir, 'bin/node'))) {
      const prevNodeDir = join(currentLink, 'node');
      let copiedFromCurrent = false;
      if (existsSync(join(prevNodeDir, 'bin/node'))) {
        try {
          const prevPins = JSON.parse(readRegularFileSync(join(currentLink, 'deploy/environment/runtime-pins.json'), 65536).toString('utf8'));
          if (prevPins.nodeVersion === version && prevPins.nodeSha256 === expectedSha) {
            const tempNode = join(runtimesDir, `.node-${version}.${process.pid}.tmp`);
            rmSync(tempNode, { recursive: true, force: true });
            exec('/bin/cp', ['-a', resolve(prevNodeDir), tempNode], { timeout: 120_000 });
            renameSync(tempNode, sharedDir);
            copiedFromCurrent = true;
          }
        } catch { /* fall through to download */ }
      }
      if (!copiedFromCurrent) {
        if (!nodeUrl || !SHA256_RE.test(String(expectedSha ?? ''))) {
          throw new Error(`Shared Node ${version} missing and runtime-pins.json lacks valid nodeUrl/nodeSha256`);
        }
        log(`Downloading pinned Node ${version}...`);
        const archive = join(runtimesDir, `.node-${version}.${process.pid}.tar.xz`);
        const extractDir = join(runtimesDir, `.node-${version}.${process.pid}.extract`);
        try {
          exec('/usr/bin/curl', ['-fsSL', '--max-time', '180', '-o', archive, nodeUrl], { timeout: 200_000 });
          const actual = sha256File(archive);
          if (actual !== expectedSha) throw new Error(`Node ${version} checksum mismatch`);
          mkdirSync(extractDir, { recursive: true, mode: 0o755 });
          exec('/usr/bin/tar', ['-xJf', archive, '-C', extractDir], { timeout: 120_000 });
          const inner = join(extractDir, `node-v${version}-linux-x64`);
          if (!existsSync(join(inner, 'bin/node'))) throw new Error(`Node archive missing node-v${version}-linux-x64`);
          if (chownRoot) exec('/bin/chown', ['-R', 'root:root', inner]);
          exec('/bin/chmod', ['-R', 'a+rX,go-w', inner]);
          renameSync(inner, sharedDir);
        } finally {
          rmSync(archive, { force: true });
          rmSync(extractDir, { recursive: true, force: true });
        }
      }
    }
    const releaseNode = join(stagingDir, 'node');
    if (!existsSync(releaseNode)) symlinkSync(nodeLink, releaseNode);
    return { nodeLink, targetDir: sharedDir, previousTarget };
  }

  function resolveOrBootstrapUv(pins) {
    const candidates = [
      join(runtimesDir, 'bin/uv'),
      join(runtimesDir, 'node/bin/uv'),
      '/usr/local/bin/uv',
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    const uvUrl = pins.uvUrl;
    const uvSha256 = pins.uvSha256;
    if (typeof uvUrl !== 'string' || !uvUrl.startsWith('https://') || !SHA256_RE.test(String(uvSha256 ?? ''))) {
      throw new Error('Browser runtime requires uv, but uv binary is missing and runtime-pins.json lacks valid uvUrl/uvSha256');
    }
    mkdirSync(join(runtimesDir, 'bin'), { recursive: true, mode: 0o755 });
    const targetUv = join(runtimesDir, 'bin/uv');
    const wheel = join(runtimesDir, `.uv-${process.pid}.${randomUUID().slice(0, 8)}.whl`);
    const tmpUv = join(runtimesDir, `bin/.uv-${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    log('Bootstrapping pinned uv into runtimes/bin/uv...');
    try {
      exec('/usr/bin/curl', ['-fsSL', '--max-time', '180', '-o', wheel, uvUrl], { timeout: 200_000 });
      const actual = sha256File(wheel);
      if (actual !== uvSha256) throw new Error('uv wheel checksum mismatch');
      const extractScript = [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as zf:',
        '    name = next(n for n in zf.namelist() if n.endswith(".data/scripts/uv"))',
        '    open(sys.argv[2], "wb").write(zf.read(name))',
      ].join('\n');
      exec(pythonBin, ['-I', '-B', '-S', '-c', extractScript, wheel, tmpUv], { timeout: 30_000 });
      chmodSync(tmpUv, 0o755);
      if (chownRoot) exec('/bin/chown', ['root:root', tmpUv], { timeout: 10_000 });
      renameSync(tmpUv, targetUv);
      return targetUv;
    } finally {
      rmSync(wheel, { force: true });
      rmSync(tmpUv, { force: true });
    }
  }

  function prepareBrowserVenvIfNeeded(stagingDir) {
    const coordEnv = readEnvFile(join(paths.configDir, 'coordinator.env'));
    if (coordEnv.OUTPOST_BROWSER_ENABLED !== 'true') return null;
    const engineDir = join(stagingDir, 'server/browser-engine');
    const lockPathEngine = join(engineDir, 'uv.lock');
    if (!existsSync(lockPathEngine)) return null;

    const lockSha = sha256File(lockPathEngine);
    const sharedVenvLink = join(runtimesDir, 'browser-venv');
    const versionedVenvDir = join(runtimesDir, `browser-venv-${lockSha.slice(0, 12)}`);
    const currentPyExists = existsSync(join(sharedVenvLink, 'bin/python'));
    const currentMarkerPath = join(sharedVenvLink, '.lock-sha256');
    const currentMatches = currentPyExists
      && existsSync(currentMarkerPath)
      && readFileSync(currentMarkerPath, 'utf8').trim() === lockSha;

    if (currentMatches) {
      return null;
    }

    const previousTarget = readSymlinkTargetOrNull(sharedVenvLink);
    const wasRealDir = !previousTarget && existsSync(sharedVenvLink) && lstatSync(sharedVenvLink).isDirectory();

    if (existsSync(join(versionedVenvDir, 'bin/python')) && existsSync(join(versionedVenvDir, '.lock-sha256'))
        && readFileSync(join(versionedVenvDir, '.lock-sha256'), 'utf8').trim() === lockSha) {
      return { linkPath: sharedVenvLink, targetDir: versionedVenvDir, previousTarget, wasRealDir, createdNew: false };
    }

    const pinsPath = join(stagingDir, 'deploy/environment/runtime-pins.json');
    const pins = existsSync(pinsPath)
      ? parseJsonSafe(readRegularFileSync(pinsPath, 65536).toString('utf8'), 'runtime-pins.json')
      : {};
    const uvBin = resolveOrBootstrapUv(pins);
    const pythonVersion = pins.pythonVersion ?? '3.13.12';
    const sharedPython = join(runtimesDir, 'python');
    const tempProject = join(runtimesDir, `.browser-sync-${process.pid}-${randomUUID().slice(0, 8)}`);
    try {
      rmSync(tempProject, { recursive: true, force: true });
      mkdirSync(tempProject, { recursive: true, mode: 0o755 });
      copyFileSync(join(engineDir, 'pyproject.toml'), join(tempProject, 'pyproject.toml'));
      copyFileSync(lockPathEngine, join(tempProject, 'uv.lock'));
      mkdirSync(sharedPython, { recursive: true, mode: 0o755 });
      log('Syncing versioned shared browser-venv...');
      exec(uvBin, ['sync', '--frozen', '--no-dev', '--project', tempProject, '--python', pythonVersion], {
        timeout: 600_000,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: '/root',
          LANG: 'C.UTF-8',
          UV_PYTHON_INSTALL_DIR: sharedPython,
          UV_PROJECT_ENVIRONMENT: join(tempProject, 'venv'),
          UV_LINK_MODE: 'copy',
        },
      });
      const newVenv = join(tempProject, 'venv');
      writeFileSync(join(newVenv, '.lock-sha256'), `${lockSha}\n`, { mode: 0o644 });
      if (chownRoot) exec('/bin/chown', ['-R', 'root:root', newVenv, sharedPython]);
      exec('/bin/chmod', ['-R', 'a+rX,go-w', newVenv, sharedPython]);
      rmSync(versionedVenvDir, { recursive: true, force: true });
      renameSync(newVenv, versionedVenvDir);
      return { linkPath: sharedVenvLink, targetDir: versionedVenvDir, previousTarget, wasRealDir, createdNew: true };
    } finally {
      rmSync(tempProject, { recursive: true, force: true });
    }
  }

  function applyRuntimePointers(nodePlan, venvPlan, operationId) {
    let legacyVenvBackup = null;
    if (nodePlan && nodePlan.targetDir !== nodePlan.previousTarget) {
      atomicSymlink(nodePlan.nodeLink, nodePlan.targetDir);
    }
    if (venvPlan) {
      if (venvPlan.wasRealDir) {
        legacyVenvBackup = join(runtimesDir, `.browser-venv-legacy-${operationId.slice(0, 8)}`);
        rmSync(legacyVenvBackup, { recursive: true, force: true });
        renameSync(venvPlan.linkPath, legacyVenvBackup);
      }
      atomicSymlink(venvPlan.linkPath, venvPlan.targetDir);
    }
    return { legacyVenvBackup };
  }

  function restoreRuntimePointers(nodePlan, venvPlan, legacyVenvBackup) {
    if (nodePlan && nodePlan.previousTarget) {
      try { atomicSymlink(nodePlan.nodeLink, nodePlan.previousTarget); } catch { /* best-effort */ }
    }
    if (venvPlan) {
      if (legacyVenvBackup && existsSync(legacyVenvBackup)) {
        try {
          rmSync(venvPlan.linkPath, { recursive: true, force: true });
          renameSync(legacyVenvBackup, venvPlan.linkPath);
        } catch { /* best-effort */ }
      } else if (venvPlan.previousTarget) {
        try { atomicSymlink(venvPlan.linkPath, venvPlan.previousTarget); } catch { /* best-effort */ }
      }
    }
  }

  function pruneUnreferencedRuntimes() {
    if (!existsSync(runtimesDir)) return;
    const keepVenvs = new Set();
    const curVenv = readSymlinkTargetOrNull(join(runtimesDir, 'browser-venv'));
    if (curVenv) keepVenvs.add(basename(curVenv));
    for (const name of readdirSync(runtimesDir)) {
      if (name.startsWith('browser-venv-') && !keepVenvs.has(name)) {
        rmSync(join(runtimesDir, name), { recursive: true, force: true });
      } else if (name.startsWith('.browser-venv-legacy-') || name.startsWith('.browser-sync-')) {
        rmSync(join(runtimesDir, name), { recursive: true, force: true });
      }
    }
  }

  function readDrainToken() {
    for (const rel of ['coordinator/drain-token', 'coordinator/worker-token']) {
      const p = join(paths.configDir, rel);
      if (existsSync(p)) {
        const val = readFileSync(p, 'utf8').trim();
        if (val) return val;
      }
    }
    return '';
  }

  async function softDrain(force, onRequest) {
    if (force) return;
    const coordPort = readEnvPort(join(paths.configDir, 'coordinator.env'), 'PORT', 4518);
    const token = readDrainToken();
    if (!token) return;
    const deadline = now() + drainTimeoutMs;
    while (now() < deadline) {
      try {
        onRequest();
        const res = await httpRequest({
          method: 'POST',
          port: coordPort,
          path: '/internal/drain',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
          timeoutMs: 2000,
        });
        if (res.status === 404 || res.status === 405 || res.status === 400) return;
        if (res.status === 200 && res.json?.idle === true) return;
      } catch {
        return;
      }
      await sleep(1000);
    }
    log('Soft drain window reached; proceeding with graceful SIGTERM restart.');
  }

  async function cancelSoftDrain() {
    try {
      const coordPort = readEnvPort(join(paths.configDir, 'coordinator.env'), 'PORT', 4518);
      const token = readDrainToken();
      if (!token) return;
      await httpRequest({
        method: 'POST',
        port: coordPort,
        path: '/internal/drain/cancel',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 2000,
      });
    } catch { /* best-effort un-drain */ }
  }

  function serviceSnapshots(units) {
    const result = [];
    for (const unit of units) {
      const proc = exec('/usr/bin/systemctl', ['show', unit, '--no-pager', '--property=ActiveState,SubState,MainPID,NRestarts'], { timeout: 5000 });
      const props = Object.fromEntries(proc.stdout.split('\n').filter(l => l.includes('=')).map(l => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1)];
      }));
      const pid = Number(props.MainPID ?? 0);
      const restarts = Number(props.NRestarts ?? -1);
      if (props.ActiveState !== 'active' || props.SubState !== 'running' || pid <= 0 || restarts < 0) {
        throw new Error(`${unit} is not running (${props.ActiveState}/${props.SubState}, pid=${pid})`);
      }
      result.push({ unit, pid, restarts });
    }
    return result;
  }

  async function verifyHealth(expectedRelease, units) {
    const coordPort = readEnvPort(join(paths.configDir, 'coordinator.env'), 'PORT', 4518);
    const workerPort = readEnvPort(join(paths.configDir, 'worker.env'), 'OUTPOST_PI_WORKER_PORT', 4520);
    const hostPort = readEnvPort(join(paths.configDir, 'host.env'), 'OUTPOST_HOST_PORT', 4519);
    const hasHost = units.includes('outpost-native-host.service');
    const workerToken = existsSync(join(paths.configDir, 'coordinator/worker-token'))
      ? readFileSync(join(paths.configDir, 'coordinator/worker-token'), 'utf8').trim()
      : '';
    const deadline = now() + healthTimeoutMs;
    let firstSnap = null;
    let stableSince = 0;
    let lastError = 'Services did not become ready in time';

    while (now() < deadline) {
      try {
        const envRes = await httpRequest({ method: 'GET', port: coordPort, path: '/v2/environment', timeoutMs: 2000 });
        if (envRes.status !== 200 || envRes.json?.runtime?.release !== expectedRelease) {
          throw new Error(`Coordinator reported release=${envRes.json?.runtime?.release ?? 'none'} (expected ${expectedRelease}, status=${envRes.status})`);
        }
        if (workerToken) {
          const workerRes = await httpRequest({
            method: 'POST',
            port: workerPort,
            path: '/v1',
            headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'management', owner: randomUUID(), request: { type: 'runtime.inventory' } }),
            timeoutMs: 3000,
          });
          if (workerRes.status !== 200 || workerRes.json?.releaseId !== expectedRelease) {
            throw new Error(`Worker reported release=${workerRes.json?.releaseId ?? 'none'} (expected ${expectedRelease}, status=${workerRes.status})`);
          }
        }
        if (hasHost) {
          const hostRes = await httpRequest({ method: 'GET', port: hostPort, path: '/health', timeoutMs: 2000 });
          if (hostRes.status !== 200 || hostRes.json?.ready !== true) {
            throw new Error(`Host executor unhealthy (status=${hostRes.status})`);
          }
        }
        const snap = serviceSnapshots(units);
        const snapKey = JSON.stringify(snap);
        if (snapKey !== firstSnap) {
          firstSnap = snapKey;
          stableSince = now();
        }
        if (now() - stableSince >= stableWindowMs) {
          return snap;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        firstSnap = null;
        stableSince = 0;
      }
      await sleep(1000);
    }
    throw new Error(`Health verification failed: ${lastError}`);
  }

  function captureJournalTail(units) {
    try {
      const args = units.flatMap(u => ['-u', u]).concat(['--no-pager', '-n', '60', '--output=short-iso']);
      const res = exec('/usr/bin/journalctl', args, { timeout: 10_000, check: false });
      return (res.stdout || res.stderr || '').trim().slice(-8192) || null;
    } catch {
      return null;
    }
  }

  const chromePolicyPath = paths.chromePolicyDir ? join(paths.chromePolicyDir, 'outpost.json') : null;

  // Ubuntu 23.10+ denies capabilities inside unprivileged user namespaces unless an
  // AppArmor profile grants `userns`; without it Chromium's sandbox aborts at launch.
  // Install the release's profile during every update so hosts never need a manual step.
  function ensureChromiumAppArmorProfile(releaseDir) {
    const restrictNamespace = join(hostRoot, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns');
    if (!existsSync(restrictNamespace) || readFileSync(restrictNamespace, 'utf8').trim() !== '1') return;
    const profile = join(hostRoot, '/etc/apparmor.d/outpost-native-chromium');
    let candidate;
    try {
      candidate = readRegularFileSync(join(releaseDir, 'deploy/environment/outpost-native-chromium.apparmor'), 8192);
    } catch {
      throw new Error('Browser dependencies missing: the release must contain the Chromium AppArmor profile.');
    }
    if (!existsSync(profile) || !readFileSync(profile).equals(candidate)) {
      atomicWriteFile(profile, candidate, 0o644, chownRoot ? { uid: 0, gid: 0 } : {});
      log('Installed Chromium AppArmor profile.');
    }
    try {
      exec('/usr/sbin/apparmor_parser', ['-r', profile], { timeout: 20_000 });
    } catch {
      throw new Error('Could not load the Chromium AppArmor profile with apparmor_parser.');
    }
  }

  function verifyBrowserDependencies(releaseDir, nodePlan, env) {
    const binary = join(releaseDir, 'browser-runtime/chrome-headless-shell-linux64/chrome-headless-shell');
    const smoke = join(releaseDir, 'server/browser/smoke.js');
    try {
      accessSync(binary, fsConstants.X_OK);
      accessSync(smoke, fsConstants.R_OK);
    } catch {
      throw new Error('Browser dependencies missing: the release must contain pinned Chromium and the launch smoke test.');
    }
    ensureChromiumAppArmorProfile(releaseDir);
    const node = nodePlan ? join(nodePlan.targetDir, 'bin/node') : join(runtimesDir, 'node/bin/node');
    const home = join(paths.dataDir, 'coordinator');
    try {
      exec('/usr/sbin/runuser', ['-u', 'outpost-coord', '--', '/usr/bin/env', '-i',
        'PATH=/usr/bin:/bin', `HOME=${home}`, 'LANG=C.UTF-8',
        ...(env.OUTPOST_CHROME_BINARY ? [`OUTPOST_CHROME_BINARY=${env.OUTPOST_CHROME_BINARY}`] : []),
        node, smoke], { timeout: 45_000 });
    } catch {
      throw new Error('Sandboxed Chromium failed its launch and streaming check as the Outpost service user.');
    }
  }

  function ensureChromeManagedPolicy(releaseDir) {
    if (!chromePolicyPath) return;
    const bundled = join(releaseDir, 'deploy/environment/chrome-policy.json');
    const policy = existsSync(bundled)
      ? parseJsonSafe(readRegularFileSync(bundled, 64 * 1024).toString('utf8'), 'chrome-policy.json')
      : CHROME_MANAGED_POLICY;
    if (!Array.isArray(policy?.URLBlocklist) || !Array.isArray(policy?.URLAllowlist)) {
      throw new Error('The release contains an invalid Chrome managed policy.');
    }
    const desired = JSON.stringify(policy, null, 2) + '\n';
    try {
      if (!existsSync(chromePolicyPath) || readFileSync(chromePolicyPath, 'utf8') !== desired) {
        atomicWriteFile(chromePolicyPath, desired, 0o644, { uid: chownRoot ? 0 : null, gid: chownRoot ? 0 : null });
      }
    } catch {
      throw new Error(`Could not install Outpost's Chrome policy at ${chromePolicyPath}. Check the server policy directory and retry the update.`);
    }
  }

  function syncCoordinatorReleaseEnv(releaseDir, useCompiled) {
    const coordEnvPath = join(paths.configDir, 'coordinator.env');
    if (!existsSync(coordEnvPath)) return;
    const raw = readFileSync(coordEnvPath, 'utf8');
    const sharedBrowserPy = join(paths.prefix, 'runtimes/browser-venv/bin/python');
    const hasSharedBrowser = existsSync(sharedBrowserPy);
    const lines = raw.split(/\r?\n/).filter(l => l.length > 0 && !l.startsWith('OUTPOST_RUNTIME_RELEASE=')).map(line => {
      if (hasSharedBrowser && line.startsWith('OUTPOST_BROWSER_PYTHON=')) {
        return `OUTPOST_BROWSER_PYTHON=${JSON.stringify(sharedBrowserPy)}`;
      }
      return line;
    });
    if (!useCompiled) {
      lines.push(`OUTPOST_RUNTIME_RELEASE=${JSON.stringify(basename(releaseDir))}`);
    }
    const next = lines.join('\n') + '\n';
    if (next !== raw) {
      atomicWriteFile(coordEnvPath, next, 0o600);
    }
  }

  function snapshotUnitAndEnvState(browserEnabled) {
    const targets = [
      { path: join(paths.configDir, 'coordinator.env'), mode: 0o600 },
      { path: join(paths.unitDir, 'outpost-native-worker.service'), mode: 0o644 },
      { path: join(paths.unitDir, 'outpost-native-coordinator.service'), mode: 0o644 },
      { path: join(paths.unitDir, 'outpost-native-host.service'), mode: 0o644 },
    ];
    if (browserEnabled && chromePolicyPath) targets.push({ path: chromePolicyPath, mode: 0o644 });
    return targets.map(({ path, mode }) => ({
      path,
      mode,
      content: existsSync(path) ? readFileSync(path, 'utf8') : null,
    }));
  }

  function restoreUnitAndEnvState(snapshot) {
    if (!snapshot) return;
    let unitChanged = false;
    for (const item of snapshot) {
      const isUnit = item.path.startsWith(paths.unitDir);
      if (item.content === null) {
        if (existsSync(item.path)) {
          rmSync(item.path, { force: true });
          if (isUnit) unitChanged = true;
        }
      } else if (!existsSync(item.path) || readFileSync(item.path, 'utf8') !== item.content) {
        atomicWriteFile(item.path, item.content, item.mode);
        if (isUnit) unitChanged = true;
      }
    }
    if (unitChanged) {
      try { exec('/usr/bin/systemctl', ['daemon-reload'], { timeout: 30_000 }); } catch { /* best-effort */ }
    }
  }

  function ensureUnitsMatchRelease(releaseDir, installation) {
    const useCompiled = existsSync(join(releaseDir, 'server/main.js'));
    syncCoordinatorReleaseEnv(releaseDir, useCompiled);
    const coordEnv = readEnvFile(join(paths.configDir, 'coordinator.env'));
    const browser = coordEnv.OUTPOST_BROWSER_ENABLED === 'true';
    if (browser && !existsSync(join(releaseDir, 'server/browser/smoke.js'))) ensureChromeManagedPolicy(releaseDir);
    const fullControl = Boolean(installation.fullControl || existsSync(join(paths.unitDir, 'outpost-native-host.service')));
    const desired = renderServiceUnits({
      prefix: paths.prefix,
      configDir: paths.configDir,
      dataDir: paths.dataDir,
      fullControl,
      useCompiled,
      browser,
    });
    let changed = false;
    for (const [name, content] of Object.entries(desired)) {
      const unitPath = join(paths.unitDir, name);
      if (!existsSync(unitPath) || readFileSync(unitPath, 'utf8') !== content) {
        atomicWriteFile(unitPath, content, 0o644);
        changed = true;
      }
    }
    if (changed) {
      exec('/usr/bin/systemctl', ['daemon-reload'], { timeout: 30_000 });
    }
  }

  function pruneReleases(keepIds) {
    if (!existsSync(releasesDir)) return;
    const keep = new Set(keepIds.filter(Boolean));
    const entries = readdirSync(releasesDir)
      .filter(name => RELEASE_ID_RE.test(name))
      .map(name => ({ name, mtime: statSync(join(releasesDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries) {
      if (keep.size >= RETAIN_RELEASES) break;
      keep.add(entry.name);
    }
    for (const entry of entries) {
      if (!keep.has(entry.name)) {
        rmSync(join(releasesDir, entry.name), { recursive: true, force: true });
      }
    }
    for (const name of readdirSync(releasesDir)) {
      if (name.startsWith('.staging-') || name.startsWith('.replaced-')) {
        rmSync(join(releasesDir, name), { recursive: true, force: true });
      }
    }
  }

  function selfUpdateCtl(releaseDir) {
    const candidate = join(releaseDir, 'deploy/environment/outpost-ctl.mjs');
    if (existsSync(candidate) && existsSync(paths.ctlBin)) {
      try {
        const nextBytes = readRegularFileSync(candidate, 4 * 1024 * 1024);
        const currBytes = readRegularFileSync(paths.ctlBin, 4 * 1024 * 1024);
        if (!nextBytes.equals(currBytes)) {
          atomicWriteFile(paths.ctlBin, nextBytes, 0o755);
          log('Updated /usr/local/bin/outpost-ctl from verified release.');
        }
      } catch (error) {
        log(`Skipped outpost-ctl self-update: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      const desiredUpdater = renderUpdaterUnits({ ctlBin: paths.ctlBin, runDir: paths.runDir });
      let changed = false;
      for (const [name, content] of Object.entries(desiredUpdater)) {
        const unitPath = join(paths.unitDir, name);
        if (!existsSync(unitPath) || readFileSync(unitPath, 'utf8') !== content) {
          atomicWriteFile(unitPath, content, 0o644);
          changed = true;
        }
      }
      if (changed) {
        exec('/usr/bin/systemctl', ['daemon-reload'], { timeout: 30_000 });
        log('Refreshed updater systemd units from verified release.');
      }
    } catch (error) {
      log(`Skipped updater unit refresh: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function apply({ tarballPath, manifestPath, fromIncoming = false, allowUnsigned = false, force = false } = {}) {
    if (requireRoot && typeof process.getuid === 'function' && process.getuid() !== 0) {
      throw new Error('outpost-ctl apply requires root');
    }
    if (fromIncoming && allowUnsigned) {
      throw new Error('--allow-unsigned is not permitted with --from-incoming');
    }
    const releaseLock = await acquireLock();
    const operationId = randomUUID();
    const startedAt = now();
    const installation = readInstallation();
    const units = activeUnits(installation);
    const oldRelease = currentReleaseId();
    const oldTarget = existsSync(currentLink) ? resolve(dirname(currentLink), readlinkSync(currentLink)) : null;

    let workDir = null;
    let stagingDir = null;
    let releaseDir = null;
    let replacedBackup = null;
    let switched = false;
    let mutatedUnits = false;
    let drainRequested = false;
    let targetReleaseId = null;
    let unitSnapshot = null;
    let nodePlan = null;
    let venvPlan = null;
    let legacyVenvBackup = null;

    try {
      ensureUpdateDirs();
      writeStatus({
        state: 'running', stage: 'Verifying release', operationId,
        targetRelease: null, startedAt, finishedAt: null, error: null, logTail: null,
      });

      // 1. Copy inputs from a single O_NOFOLLOW FD into root-owned 0700 workDir (never rename untrusted paths).
      mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
      workDir = join(releasesDir, `.staging-in-${operationId.slice(0, 8)}`);
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const privateTar = join(workDir, 'release.tar.gz');
      const privateJson = join(workDir, 'release.json');

      let metadata = null;
      if (fromIncoming) {
        const incTar = join(incomingDir, 'incoming.tar.gz');
        const incJson = join(incomingDir, 'incoming.json');
        const entryPresent = (p) => { try { lstatSync(p); return true; } catch { return false; } };
        if (!entryPresent(incTar) || !entryPresent(incJson)) {
          throw new Error('No staged update found in /var/lib/outpost-native/update/incoming/incoming.*');
        }
        try {
          copyUntrustedRegularFile(incTar, privateTar, maxArchiveBytes, updateDir);
          copyUntrustedRegularFile(incJson, privateJson, MAX_MANIFEST_BYTES, updateDir);
        } finally {
          rmSync(incTar, { force: true });
          rmSync(incJson, { force: true });
        }
        metadata = parseJsonSafe(readRegularFileSync(privateJson, MAX_MANIFEST_BYTES).toString('utf8'), 'incoming.json');
      } else {
        if (!tarballPath || !existsSync(tarballPath)) {
          throw new Error(`Release archive not found: ${tarballPath ?? '(missing)'}`);
        }
        const tarStat = statSync(tarballPath);
        if (!tarStat.isFile() || tarStat.size <= 0 || tarStat.size > maxArchiveBytes) {
          throw new Error(`Release archive size out of bounds (${tarStat.size} bytes)`);
        }
        copyFileSync(tarballPath, privateTar);
        chmodSync(privateTar, 0o600);
        const resolvedManifest = manifestPath ?? (existsSync(tarballPath.replace(/\.tar\.gz$/, '.json')) ? tarballPath.replace(/\.tar\.gz$/, '.json') : null);
        if (resolvedManifest && existsSync(resolvedManifest)) {
          metadata = parseJsonSafe(readFileSync(resolvedManifest, 'utf8'), basename(resolvedManifest));
        }
      }

      // 2. Verify publisher Ed25519 signature + SHA-256 (unless root CLI explicitly passed --allow-unsigned).
      if (!allowUnsigned) {
        const publisherKey = readPublisherKey(paths.configDir);
        const signed = verifySignedRelease(metadata, privateTar, publisherKey);
        targetReleaseId = signed.manifest.id;
      }

      // 3. Strictly validate tarball members, symlinks, and uncompressed size, then extract safely.
      writeStatus({
        state: 'running', stage: 'Staging release files', operationId,
        targetRelease: targetReleaseId, startedAt, finishedAt: null, error: null, logTail: null,
      });
      stagingDir = join(releasesDir, `.staging-${operationId.slice(0, 8)}`);
      mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
      await extractValidatedTarball(privateTar, stagingDir, {
        maxArchiveBytes,
        maxUncompressedBytes,
        maxEntries: maxArchiveEntries,
      });
      rmSync(workDir, { recursive: true, force: true });
      workDir = null;

      const manifestFile = join(stagingDir, 'host-manifest.json');
      if (!existsSync(manifestFile)) throw new Error('Release archive missing host-manifest.json');
      const manifest = parseJsonSafe(readRegularFileSync(manifestFile, 65536).toString('utf8'), 'host-manifest.json');
      if (typeof manifest.id !== 'string' || !RELEASE_ID_RE.test(manifest.id)) {
        throw new Error(`Invalid release id in host-manifest.json: ${manifest.id}`);
      }
      if (targetReleaseId && manifest.id !== targetReleaseId) {
        throw new Error(`Archive manifest id (${manifest.id}) does not match signed id (${targetReleaseId})`);
      }
      targetReleaseId = manifest.id;

      const hasMain = existsSync(join(stagingDir, 'server/main.js')) || existsSync(join(stagingDir, 'server/main.ts'));
      const hasWorker = existsSync(join(stagingDir, 'server/pi-worker/main.js')) || existsSync(join(stagingDir, 'server/pi-worker/main.ts'));
      const hasHost = existsSync(join(stagingDir, 'deploy/agent/host-executor.mjs'));
      if (!hasMain || !hasWorker || !hasHost) {
        throw new Error('Release archive is missing required server entrypoints');
      }
      if (!existsSync(join(stagingDir, 'node_modules'))) {
        throw new Error('Release archive is missing prebuilt node_modules (build with scripts/package-host-release.mjs)');
      }

      const lockPathPkg = join(stagingDir, 'package-lock.json');
      const pkg = parseJsonSafe(readRegularFileSync(join(stagingDir, 'package.json'), 1024 * 1024).toString('utf8'), 'package.json');
      atomicWriteFile(join(stagingDir, 'pi-release.json'), JSON.stringify({
        id: targetReleaseId,
        piVersion: manifest.piVersion ?? pkg.dependencies?.['@earendil-works/pi-coding-agent'] ?? 'unknown',
        lockHash: existsSync(lockPathPkg) ? sha256File(lockPathPkg) : '0'.repeat(64),
        profile: join(paths.dataDir, 'worker/profile'),
      }), 0o644);

      const coordEnv = readEnvFile(join(paths.configDir, 'coordinator.env'));
      const browserEnabled = coordEnv.OUTPOST_BROWSER_ENABLED === 'true';

      // Materialize immutable runtimes before testing the staged release or switching pointers.
      nodePlan = prepareSharedNode(stagingDir);
      venvPlan = prepareBrowserVenvIfNeeded(stagingDir);
      if (chownRoot) exec('/bin/chown', ['-R', 'root:root', stagingDir], { timeout: 60_000 });
      exec('/bin/chmod', ['-R', 'a+rX,go-w', stagingDir], { timeout: 60_000 });

      if (browserEnabled && verifyHost) {
        writeStatus({
          state: 'running', stage: 'Checking server browser dependencies', operationId,
          targetRelease: targetReleaseId, startedAt, finishedAt: null, error: null, logTail: null,
        });
        verifyBrowserDependencies(stagingDir, nodePlan, coordEnv);
      }

      releaseDir = join(releasesDir, targetReleaseId);
      if (existsSync(releaseDir)) {
        replacedBackup = join(releasesDir, `.replaced-${operationId.slice(0, 8)}`);
        renameSync(releaseDir, replacedBackup);
      }
      renameSync(stagingDir, releaseDir);
      stagingDir = null;

      // 4. Soft in-memory drain (no persistent SQLite lock!).
      writeStatus({
        state: 'running', stage: 'Draining active work', operationId,
        targetRelease: targetReleaseId, startedAt, finishedAt: null, error: null, logTail: null,
      });
      await softDrain(force, () => { drainRequested = true; });

      // 5. Snapshot unit/env state, flip runtimes + units + current atomically, and restart services.
      writeStatus({
        state: 'running', stage: 'Switching release and restarting services', operationId,
        targetRelease: targetReleaseId, startedAt, finishedAt: null, error: null, logTail: null,
      });
      log(`Switching ${oldRelease ?? 'none'} -> ${targetReleaseId}`);
      unitSnapshot = snapshotUnitAndEnvState(browserEnabled);
      switched = true;
      mutatedUnits = true;
      ({ legacyVenvBackup } = applyRuntimePointers(nodePlan, venvPlan, operationId));
      ensureUnitsMatchRelease(releaseDir, installation);
      atomicSymlink(currentLink, releaseDir);
      exec('/usr/bin/systemctl', ['restart', ...units], { timeout: 90_000 });

      // 6. Health check.
      writeStatus({
        state: 'running', stage: 'Verifying service health', operationId,
        targetRelease: targetReleaseId, startedAt, finishedAt: null, error: null, logTail: null,
      });
      await verifyHealth(targetReleaseId, units);

      // 7. Commit.
      if (oldTarget && oldTarget !== releaseDir && existsSync(oldTarget)) {
        atomicSymlink(previousLink, oldTarget);
      }
      const nextInstallation = {
        ...installation,
        release: targetReleaseId,
        ...(oldRelease && oldRelease !== targetReleaseId ? { previousRelease: oldRelease } : {}),
      };
      if (existsSync(join(paths.configDir, 'installation.json'))) {
        atomicWriteFile(join(paths.configDir, 'installation.json'), JSON.stringify(nextInstallation, null, 2) + '\n', 0o644);
      }
      selfUpdateCtl(releaseDir);
      if (replacedBackup) rmSync(replacedBackup, { recursive: true, force: true });
      if (legacyVenvBackup) rmSync(legacyVenvBackup, { recursive: true, force: true });
      pruneReleases([targetReleaseId, oldRelease, previousReleaseId()]);
      pruneUnreferencedRuntimes();

      const done = writeStatus({
        state: 'succeeded',
        stage: `Updated to ${targetReleaseId}`,
        operationId,
        currentRelease: targetReleaseId,
        previousRelease: oldRelease !== targetReleaseId ? oldRelease : previousReleaseId(),
        targetRelease: targetReleaseId,
        startedAt,
        finishedAt: now(),
        error: null,
        logTail: null,
      });
      log(`Update succeeded: ${targetReleaseId} in ${Math.round((done.finishedAt - startedAt) / 1000)}s`);
      return done;
    } catch (error) {
      const message = sanitizePublicError(error);
      log(`Update failed: ${message}`);
      const logTail = switched ? captureJournalTail(units) : null;

      if (workDir) rmSync(workDir, { recursive: true, force: true });
      if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });

      if (switched && oldTarget) {
        writeStatus({
          state: 'running', stage: 'Health check failed; rolling back to previous release',
          operationId, targetRelease: targetReleaseId, startedAt, finishedAt: null, error: message, logTail,
        });
        try {
          if (replacedBackup && releaseDir) {
            if (existsSync(releaseDir)) rmSync(releaseDir, { recursive: true, force: true });
            renameSync(replacedBackup, releaseDir);
            replacedBackup = null;
          }
          const restorePath = oldTarget === releaseDir ? releaseDir : oldTarget;
          restoreRuntimePointers(nodePlan, venvPlan, legacyVenvBackup);
          if (mutatedUnits && unitSnapshot) {
            restoreUnitAndEnvState(unitSnapshot);
          } else {
            ensureUnitsMatchRelease(restorePath, installation);
          }
          atomicSymlink(currentLink, restorePath);
          exec('/usr/bin/systemctl', ['restart', ...units], { timeout: 90_000 });
          if (oldRelease) await verifyHealth(oldRelease, units);
          if (releaseDir && releaseDir !== restorePath) {
            rmSync(releaseDir, { recursive: true, force: true });
          }
          if (venvPlan?.createdNew && venvPlan.targetDir !== readSymlinkTargetOrNull(venvPlan.linkPath)) {
            rmSync(venvPlan.targetDir, { recursive: true, force: true });
          }
          const rolled = writeStatus({
            state: 'rolled_back',
            stage: `Rolled back to ${oldRelease ?? 'previous release'}`,
            operationId,
            currentRelease: oldRelease,
            previousRelease: previousReleaseId(),
            targetRelease: targetReleaseId,
            startedAt,
            finishedAt: now(),
            error: message,
            logTail,
          });
          log(`Rollback verified: ${oldRelease}`);
          return rolled;
        } catch (rbError) {
          const rbMsg = sanitizePublicError(rbError);
          log(`Rollback failed: ${rbMsg}`);
          return writeStatus({
            state: 'failed',
            stage: 'Update and automatic rollback failed; inspect server logs',
            operationId,
            targetRelease: targetReleaseId,
            startedAt,
            finishedAt: now(),
            error: `${message} | Rollback error: ${rbMsg}`,
            logTail: captureJournalTail(units) ?? logTail,
          });
        }
      }

      // Pre-switch failure recovery: unconditionally restore replacedBackup, restore units if touched, and un-drain coordinator.
      if (replacedBackup && releaseDir) {
        if (existsSync(releaseDir)) rmSync(releaseDir, { recursive: true, force: true });
        renameSync(replacedBackup, releaseDir);
        replacedBackup = null;
      } else if (releaseDir && releaseDir !== oldTarget && existsSync(releaseDir)) {
        rmSync(releaseDir, { recursive: true, force: true });
      }
      if (venvPlan?.createdNew && existsSync(venvPlan.targetDir)) {
        rmSync(venvPlan.targetDir, { recursive: true, force: true });
      }
      if (mutatedUnits && unitSnapshot) {
        restoreUnitAndEnvState(unitSnapshot);
      }
      return writeStatus({
        state: 'failed',
        stage: 'Update failed before switch; current release untouched',
        operationId,
        targetRelease: targetReleaseId,
        startedAt,
        finishedAt: now(),
        error: message,
        logTail,
      });
    } finally {
      if (drainRequested && !switched) await cancelSoftDrain();
      await releaseLock();
    }
  }

  async function rollback({ force = false } = {}) {
    if (requireRoot && typeof process.getuid === 'function' && process.getuid() !== 0) {
      throw new Error('outpost-ctl rollback requires root');
    }
    const releaseLock = await acquireLock();
    const operationId = randomUUID();
    const startedAt = now();
    const installation = readInstallation();
    const units = activeUnits(installation);
    const current = currentReleaseId();
    const previous = previousReleaseId();
    const currDir = current ? join(releasesDir, current) : null;
    let drainRequested = false;
    let switched = false;
    let unitSnapshot = null;

    try {
      if (!previous || !existsSync(join(releasesDir, previous))) {
        throw new Error('No previous release available to roll back to');
      }
      if (previous === current) {
        throw new Error(`Already running ${current}`);
      }
      const prevDir = join(releasesDir, previous);
      writeStatus({
        state: 'running', stage: `Rolling back to ${previous}`, operationId,
        targetRelease: previous, startedAt, finishedAt: null, error: null, logTail: null,
      });
      await softDrain(force, () => { drainRequested = true; });
      unitSnapshot = snapshotUnitAndEnvState(readEnvFile(join(paths.configDir, 'coordinator.env')).OUTPOST_BROWSER_ENABLED === 'true');
      switched = true;
      ensureUnitsMatchRelease(prevDir, installation);
      atomicSymlink(currentLink, prevDir);
      exec('/usr/bin/systemctl', ['restart', ...units], { timeout: 90_000 });
      await verifyHealth(previous, units);
      if (currDir && existsSync(currDir)) atomicSymlink(previousLink, currDir);
      if (existsSync(join(paths.configDir, 'installation.json'))) {
        atomicWriteFile(join(paths.configDir, 'installation.json'), JSON.stringify({
          ...installation, release: previous, ...(current ? { previousRelease: current } : {}),
        }, null, 2) + '\n', 0o644);
      }
      return writeStatus({
        state: 'succeeded',
        stage: `Rolled back to ${previous}`,
        operationId,
        currentRelease: previous,
        previousRelease: current,
        targetRelease: previous,
        startedAt,
        finishedAt: now(),
        error: null,
        logTail: null,
      });
    } catch (error) {
      const message = sanitizePublicError(error);
      const logTail = switched ? captureJournalTail(units) : null;
      if (switched && currDir && existsSync(currDir)) {
        log(`Manual rollback to ${previous} failed (${message}); restoring ${current}...`);
        try {
          if (unitSnapshot) {
            restoreUnitAndEnvState(unitSnapshot);
          } else {
            ensureUnitsMatchRelease(currDir, installation);
          }
          atomicSymlink(currentLink, currDir);
          exec('/usr/bin/systemctl', ['restart', ...units], { timeout: 90_000 });
          if (current) await verifyHealth(current, units);
          return writeStatus({
            state: 'failed',
            stage: `Manual rollback failed; automatically restored ${current}`,
            operationId,
            currentRelease: current,
            previousRelease: previous,
            targetRelease: previous,
            startedAt,
            finishedAt: now(),
            error: message,
            logTail,
          });
        } catch (revertError) {
          const revertMsg = sanitizePublicError(revertError);
          log(`Auto-revert after failed manual rollback also failed: ${revertMsg}`);
          return writeStatus({
            state: 'failed',
            stage: 'Manual rollback and auto-revert both failed; inspect server logs',
            operationId,
            targetRelease: previous,
            startedAt,
            finishedAt: now(),
            error: `${message} | Auto-revert error: ${revertMsg}`,
            logTail: captureJournalTail(units) ?? logTail,
          });
        }
      }
      return writeStatus({
        state: 'failed',
        stage: 'Manual rollback failed',
        operationId,
        targetRelease: previous,
        startedAt,
        finishedAt: now(),
        error: message,
        logTail,
      });
    } finally {
      if (drainRequested && !switched) await cancelSoftDrain();
      await releaseLock();
    }
  }

  function handleTrigger(rawInput) {
    const line = String(rawInput ?? '').trim();
    let action = line;
    if (line.startsWith('{')) {
      try { action = JSON.parse(line).action; } catch { return { ok: false, error: 'invalid_json' }; }
    }
    if (action !== 'apply' && action !== 'rollback') {
      return { ok: false, error: 'invalid_action' };
    }
    const unit = action === 'apply' ? 'outpost-update.service' : 'outpost-rollback.service';
    const stateCheck = exec(
      '/usr/bin/systemctl',
      ['show', '--property=ActiveState', '--value', 'outpost-update.service', 'outpost-rollback.service'],
      { check: false, timeout: 5000 },
    );
    const states = String(stateCheck.stdout ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (states.some(s => BUSY_ACTIVE_STATES.has(s)) || isLockHeld()) {
      return { ok: false, error: 'update_in_progress' };
    }
    const start = exec('/usr/bin/systemctl', ['start', '--no-block', unit], { check: false, timeout: 10_000 });
    if (start.status !== 0) {
      return { ok: false, error: (start.stderr || 'failed_to_start_unit').trim() };
    }
    return { ok: true, started: true, action };
  }

  return { status: readStatus, apply, rollback, handleTrigger };
}

function readBoundedStdin(maxBytes = 256) {
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  while (total <= maxBytes) {
    let n = 0;
    try {
      n = readSync(0, buf, total, buf.length - total, null);
    } catch (err) {
      if (err?.code === 'EAGAIN') continue;
      throw err;
    }
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new Error('Trigger input exceeds maximum allowed size');
    }
  }
  return buf.subarray(0, total).toString('utf8');
}

async function cli(argv) {
  const [command, ...rest] = argv;
  const ctrl = createController();
  if (command === 'status') {
    process.stdout.write(JSON.stringify(ctrl.status(), null, 2) + '\n');
    return 0;
  }
  if (command === 'trigger') {
    const input = readBoundedStdin(256);
    const reply = ctrl.handleTrigger(input);
    process.stdout.write(JSON.stringify(reply) + '\n');
    return reply.ok ? 0 : 1;
  }
  if (command === 'apply') {
    let tarballPath = null;
    let manifestPath = null;
    let fromIncoming = false;
    let allowUnsigned = false;
    let force = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--from-incoming') fromIncoming = true;
      else if (arg === '--allow-unsigned') allowUnsigned = true;
      else if (arg === '--force') force = true;
      else if (arg === '--manifest') manifestPath = rest[++i];
      else if (!arg.startsWith('-')) tarballPath = arg;
      else throw new Error(`Unknown option: ${arg}`);
    }
    const result = await ctrl.apply({ tarballPath, manifestPath, fromIncoming, allowUnsigned, force });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.state === 'succeeded' ? 0 : 1;
  }
  if (command === 'rollback') {
    const force = rest.includes('--force');
    const result = await ctrl.rollback({ force });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.state === 'succeeded' ? 0 : 1;
  }
  process.stderr.write('Usage: outpost-ctl <status | apply [--from-incoming | <tarball.tar.gz>] [--manifest FILE] [--allow-unsigned] [--force] | rollback [--force] | trigger>\n');
  return 2;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  cli(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
