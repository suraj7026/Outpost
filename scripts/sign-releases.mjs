import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const service = 'dev.outpost.release-signing', account = 'publisher-v1';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const requiredTools = Object.freeze(['automation.list', 'automation.save', 'automation.set_paused']);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export const rawPublicKey = key => {
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' });
  assert.equal(der.subarray(0, 12).toString('hex'), '302a300506032b6570032100');
  assert.equal(der.length, 44);
  return der.subarray(12).toString('base64');
};

export function loadSigningKey() {
  if (process.env.OUTPOST_RELEASE_SIGNING_KEY_FILE) {
    const path = resolve(process.env.OUTPOST_RELEASE_SIGNING_KEY_FILE), info = lstatSync(path);
    if (!info.isFile() || (info.mode & 0o077) || info.size > 16384) throw Error('Publisher key must be a private regular file (0600).');
    const bytes = readFileSync(path);
    try {
      const key = createPrivateKey(bytes);
      assert.equal(key.asymmetricKeyType, 'ed25519');
      return key;
    } finally { bytes.fill(0); }
  }
  if (process.platform !== 'darwin') throw Error('Set OUTPOST_RELEASE_SIGNING_KEY_FILE to a private Ed25519 PEM file.');
  let bytes;
  try {
    bytes = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], { timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    const der = Buffer.from(bytes.toString().trim(), 'base64');
    try {
      const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      assert.equal(key.asymmetricKeyType, 'ed25519');
      return key;
    } finally { der.fill(0); }
  } catch {
    throw Error('Publisher signing key unavailable. Run node scripts/sign-releases.mjs --init once, or allow Keychain access.');
  } finally { bytes?.fill(0); }
}

function initializeKeychain() {
  if (process.platform !== 'darwin' || process.env.OUTPOST_RELEASE_SIGNING_KEY_FILE) {
    throw Error('Keychain initialization is macOS-only and cannot replace an explicit CI key.');
  }
  try {
    const existing = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], { timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    existing.fill(0);
    console.log('Existing publisher key retained. Public key:', rawPublicKey(loadSigningKey()));
    return;
  } catch (error) {
    if (error.status !== 44) throw Error('Unable to establish whether a publisher key already exists; no key created.');
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const input = Buffer.from(`add-generic-password -s ${service} -a ${account} -w ${der.toString('base64')}\n`);
  try {
    execFileSync('/usr/bin/security', ['-i'], { input, timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] });
    assert.equal(rawPublicKey(loadSigningKey()), rawPublicKey(privateKey));
    console.log('Created build-only publisher key in macOS Keychain. Public key:', rawPublicKey(privateKey));
  } catch { throw Error('Publisher key creation was not confirmed. Inspect Keychain before trying again.'); }
  finally { input.fill(0); der.fill(0); }
}

export function signArtifact(metadata, bytes, key, contents) {
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.equal(metadata.schema, 1);
  assert.equal(metadata.id, metadata.manifest.id);
  assert.equal(metadata.sha256, hash(bytes));
  assert.equal(metadata.size, bytes.length);
  assert.ok(bytes.length > 0 && bytes.length <= MAX_ARCHIVE_BYTES);
  const manifest = metadata.manifest;
  assert.deepEqual(Object.keys(manifest).sort(), ['schema', 'id', 'protocolVersion', 'layoutVersion', 'compatibility', 'sequence', 'rollback', 'piVersion', 'extensions'].sort());
  assert.ok(/^host-[a-f0-9]{20}$/.test(manifest.id));
  assert.equal(manifest.schema, 2);
  assert.equal(manifest.protocolVersion, 2);
  assert.equal(manifest.layoutVersion, 1);
  assert.equal(manifest.compatibility, 'native-v1');
  assert.equal(manifest.rollback, true);
  assert.ok(Number.isSafeInteger(manifest.sequence) && manifest.sequence > 0);
  assert.deepEqual(contents.manifest, manifest);
  assert.equal(contents.runtimePinsSha256, metadata.runtimePinsSha256);
  assert.ok(/^[a-f0-9]{64}$/.test(metadata.runtimePinsSha256));

  const required = [
    'package.json',
    'package-lock.json',
    'server/main.js',
    'server/pi-worker/main.js',
    'deploy/agent/host-executor.mjs',
    'deploy/environment/outpost-ctl.mjs',
    'server/gateway/coordinator.js',
    'server/gateway/http.js',
    'server/artifacts/workspace-review.js',
    'server/policy/trust.js',
    'server/core/ledger.js',
    'server/scheduler/tools.js',
  ];
  for (const path of required) assert.ok(contents.files.includes(path), `Incomplete release: ${path}`);
  assert.deepEqual(metadata.requiredTools, requiredTools);
  const payload = Buffer.from(JSON.stringify({
    schema: 1,
    manifest,
    sha256: metadata.sha256,
    size: bytes.length,
    runtimePinsSha256: metadata.runtimePinsSha256,
    requiredTools,
  }));
  const signature = sign(null, payload, key);
  assert.ok(verify(null, payload, createPublicKey(key), signature));
  return {
    ...metadata,
    authorization: {
      payload: payload.toString('base64'),
      signature: signature.toString('base64'),
      publisherPublicKey: rawPublicKey(key),
    },
  };
}

export function inspectArchive(input) {
  const bytes = Buffer.isBuffer(input) ? input : readFileSync(input);
  const output = execFileSync('python3', ['-c', `import gzip,hashlib,io,json,posixpath,pathlib,sys,tarfile
raw=sys.stdin.buffer.read(${MAX_ARCHIVE_BYTES}+1)
assert 0<len(raw)<=${MAX_ARCHIVE_BYTES}
with tarfile.open(fileobj=io.BytesIO(raw),mode='r|gz') as archive:
 files=set();names=set();total=0;manifest=None;pins=None
 for count,member in enumerate(archive,1):
  assert count<=100000
  path=pathlib.PurePosixPath(member.name)
  assert not path.is_absolute() and '..' not in path.parts and not member.issparse()
  name=path.as_posix()
  assert name not in names;names.add(name)
  if member.issym():
   assert name.startswith('node_modules/')
   target=posixpath.normpath(posixpath.join(posixpath.dirname(name),member.linkname))
   assert not member.linkname.startswith('/') and not target.startswith('..') and target.startswith('node_modules/')
  elif member.isdir():
   pass
  elif member.isfile():
   total+=member.size
   assert total<=512*1024*1024
   files.add(name)
   if name=='host-manifest.json':
    manifest=json.load(archive.extractfile(member))
   elif name=='deploy/environment/runtime-pins.json':
    pins=archive.extractfile(member).read()
  else:
   raise ValueError('Unsafe tar member type: '+name)
 for name in files:
  assert not any(parent.as_posix() in files for parent in pathlib.PurePosixPath(name).parents)
 assert manifest is not None and pins is not None
 top_files=sorted(f for f in files if not f.startswith('node_modules/'))
 print(json.dumps({'files':top_files,'manifest':manifest,'runtimePinsSha256':hashlib.sha256(pins).hexdigest()}))
`], { input: bytes, timeout: 120000, maxBuffer: 8 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(output);
}

export function signBundles(directory, key) {
  const path = join(directory, 'host-release.json');
  const archive = join(directory, 'host-release.tar.gz');
  const metadata = JSON.parse(readFileSync(path));
  const bytes = readFileSync(archive);
  const value = signArtifact(metadata, bytes, key, inspectArchive(bytes));
  const temporary = path + '.signed';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o644 });
  renameSync(temporary, path);
  console.log(`Signed ${value.id}: ${(bytes.length / 1024 / 1024).toFixed(2)} MiB; publisher ${value.authorization.publisherPublicKey}`);
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--init') initializeKeychain();
  else if (args.length === 1 && args[0] === '--public-key') console.log(rawPublicKey(loadSigningKey()));
  else if (!args.length) signBundles(join(root, 'desktop/src-tauri/resources'), loadSigningKey());
  else throw Error('Usage: node scripts/sign-releases.mjs [--init | --public-key]');
}
