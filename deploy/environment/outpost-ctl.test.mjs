import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  createController,
  readEnvPort,
  renderServiceUnits,
  renderUpdaterUnits,
  validateTarballEntries,
  verifySignedRelease,
} from './outpost-ctl.mjs';

function makePublisherKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { privateKey, publicKeyBase64: spki.subarray(12).toString('base64') };
}

function makeTarHeader({ name, mode = 0o644, size = 0, typeflag = '0', linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), 'utf8');
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  if (linkname) header.write(linkname, 157, Math.min(linkname.length, 100), 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function buildCraftedTarGz(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = entry.data ? Buffer.from(entry.data) : Buffer.alloc(0);
    parts.push(makeTarHeader({
      name: entry.name,
      mode: entry.mode ?? (entry.typeflag === '5' ? 0o755 : 0o644),
      size: data.length,
      typeflag: entry.typeflag ?? '0',
      linkname: entry.linkname ?? '',
    }));
    if (data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

function makeReleaseTarball(workDir, releaseId, keyPair, { includeNodeModules = true, compiled = true, extraFiles = {}, extraSymlinks = {}, executables = [] } = {}) {
  const stage = join(workDir, `build-${releaseId}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(join(stage, 'server/pi-worker'), { recursive: true });
  mkdirSync(join(stage, 'deploy/agent'), { recursive: true });
  mkdirSync(join(stage, 'deploy/environment'), { recursive: true });
  if (includeNodeModules) {
    mkdirSync(join(stage, 'node_modules/zod'), { recursive: true });
    writeFileSync(join(stage, 'node_modules/zod/index.js'), 'export {};\n');
    mkdirSync(join(stage, 'node_modules/.bin'), { recursive: true });
    symlinkSync('../zod/index.js', join(stage, 'node_modules/.bin/zod'));
  }
  const manifest = {
    schema: 2,
    id: releaseId,
    protocolVersion: 2,
    layoutVersion: 1,
    compatibility: 'native-v1',
    sequence: 10,
    piVersion: '1.5.2',
    extensions: [{ name: 'pi-ollama-cloud', version: '0.13.1' }],
    rollback: true,
  };
  writeFileSync(join(stage, 'host-manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    name: 'outpost',
    dependencies: { '@earendil-works/pi-coding-agent': '1.5.2', 'pi-ollama-cloud': '0.13.1' },
  }));
  writeFileSync(join(stage, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  writeFileSync(join(stage, compiled ? 'server/main.js' : 'server/main.ts'), 'console.log("coord");\n');
  writeFileSync(join(stage, compiled ? 'server/pi-worker/main.js' : 'server/pi-worker/main.ts'), 'console.log("worker");\n');
  writeFileSync(join(stage, 'deploy/agent/host-executor.mjs'), 'console.log("host");\n');
  writeFileSync(join(stage, 'deploy/environment/runtime-pins.json'), JSON.stringify({
    nodeVersion: '24.22.1',
    nodeUrl: 'https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz',
    nodeSha256: 'a'.repeat(64),
  }));
  for (const [rel, content] of Object.entries(extraFiles)) {
    mkdirSync(dirname(join(stage, rel)), { recursive: true });
    writeFileSync(join(stage, rel), content);
  }
  for (const [rel, target] of Object.entries(extraSymlinks)) {
    mkdirSync(dirname(join(stage, rel)), { recursive: true });
    symlinkSync(target, join(stage, rel));
  }
  for (const rel of executables) chmodSync(join(stage, rel), 0o755);
  const tarPath = join(workDir, `${releaseId}-${Math.random().toString(16).slice(2, 6)}.tar.gz`);
  execFileSync('/usr/bin/tar', ['-czf', tarPath, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const bytes = readFileSync(tarPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const payload = Buffer.from(JSON.stringify({ schema: 1, manifest, sha256, size: bytes.length }));
  const signature = sign(null, payload, keyPair.privateKey).toString('base64');
  const metadata = {
    schema: 1,
    id: releaseId,
    manifest,
    sha256,
    size: bytes.length,
    authorization: {
      payload: payload.toString('base64'),
      signature,
      publisherPublicKey: keyPair.publicKeyBase64,
    },
  };
  const jsonPath = tarPath.replace(/\.tar\.gz$/, '.json');
  writeFileSync(jsonPath, JSON.stringify(metadata, null, 2));
  return { tarPath, jsonPath, metadata, sha256 };
}

function makeSandbox(keyPair, oldReleaseId = 'host-11111111111111111111') {
  const root = mkdtempSync(join(tmpdir(), 'outpost-ctl-test-'));
  const paths = {
    prefix: join(root, 'opt/outpost-native'),
    configDir: join(root, 'etc/outpost-native'),
    dataDir: join(root, 'var/lib/outpost-native'),
    runDir: join(root, 'run/outpost-updater'),
    unitDir: join(root, 'etc/systemd/system'),
    ctlBin: join(root, 'usr/local/bin/outpost-ctl'),
    chromePolicyDir: join(root, 'etc/opt/chrome/policies/managed'),
  };
  mkdirSync(join(paths.prefix, 'releases', oldReleaseId, 'server'), { recursive: true });
  mkdirSync(join(paths.prefix, 'runtimes/node-24.22.1/bin'), { recursive: true });
  writeFileSync(join(paths.prefix, 'runtimes/node-24.22.1/bin/node'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync(join(paths.prefix, 'runtimes/node-24.22.1'), join(paths.prefix, 'runtimes/node'));
  writeFileSync(join(paths.prefix, 'releases', oldReleaseId, 'server/main.js'), 'console.log("old");\n');
  symlinkSync(join(paths.prefix, 'releases', oldReleaseId), join(paths.prefix, 'current'));

  mkdirSync(join(paths.configDir, 'coordinator'), { recursive: true });
  mkdirSync(join(paths.dataDir, 'update/incoming'), { recursive: true });
  mkdirSync(paths.runDir, { recursive: true });
  mkdirSync(paths.unitDir, { recursive: true });
  mkdirSync(dirname(paths.ctlBin), { recursive: true });
  writeFileSync(paths.ctlBin, '#!/bin/sh\n# old ctl\n', { mode: 0o755 });
  writeFileSync(join(paths.configDir, 'publisher.pub'), `${keyPair.publicKeyBase64}\n`);
  writeFileSync(join(paths.configDir, 'installation.json'), JSON.stringify({
    schema: 1, layoutVersion: 1, environmentId: '11111111-1111-4111-8111-111111111111',
    release: oldReleaseId, apiPort: 4518, fullControl: true,
  }));
  writeFileSync(join(paths.configDir, 'coordinator.env'), 'PORT="4518"\n');
  writeFileSync(join(paths.configDir, 'worker.env'), 'OUTPOST_PI_WORKER_PORT="4520"\n');
  writeFileSync(join(paths.configDir, 'host.env'), 'OUTPOST_HOST_PORT="4519"\n');
  writeFileSync(join(paths.configDir, 'coordinator/worker-token'), 'a'.repeat(64));
  writeFileSync(join(paths.configDir, 'coordinator/drain-token'), 'd'.repeat(64));

  return { root, paths, oldReleaseId };
}

describe('outpost-ctl', () => {
  it('parses configured ports from systemd env files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'outpost-env-'));
    try {
      const f = join(dir, 'coordinator.env');
      writeFileSync(f, '# comment\nPORT="4999"\nOUTPOST_PI_WORKER_PORT=5120\n');
      assert.equal(readEnvPort(f, 'PORT', 4518), 4999);
      assert.equal(readEnvPort(f, 'OUTPOST_PI_WORKER_PORT', 4520), 5120);
      assert.equal(readEnvPort(f, 'MISSING', 4519), 4519);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects tampered tarballs and wrong publisher keys', () => {
    const work = mkdtempSync(join(tmpdir(), 'outpost-sig-'));
    try {
      const keyA = makePublisherKey();
      const keyB = makePublisherKey();
      const { tarPath, metadata } = makeReleaseTarball(work, 'host-22222222222222222222', keyA);
      const signed = verifySignedRelease(metadata, tarPath, keyA.publicKeyBase64);
      assert.equal(signed.manifest.id, 'host-22222222222222222222');

      assert.throws(() => verifySignedRelease(metadata, tarPath, keyB.publicKeyBase64), /publisher key/i);
      writeFileSync(tarPath, Buffer.concat([readFileSync(tarPath), Buffer.from('x')]));
      assert.throws(() => verifySignedRelease(metadata, tarPath, keyA.publicKeyBase64), /checksum mismatch|size out of bounds/i);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('applies a signed release atomically, preserves node_modules symlinks, updates ctl & updater units, checks the staged Chromium runtime, and prunes old releases', async () => {
    const key = makePublisherKey();
    const { root, paths, oldReleaseId } = makeSandbox(key);
    try {
      writeFileSync(join(paths.configDir, 'coordinator.env'), 'PORT="4518"\nOUTPOST_BROWSER_ENABLED="true"\n');
      for (const id of ['host-00000000000000000001', 'host-00000000000000000002', 'host-00000000000000000003']) {
        mkdirSync(join(paths.prefix, 'releases', id), { recursive: true });
      }
      const targetId = 'host-22222222222222222222';
      const executable = 'browser-runtime/chrome-headless-shell-linux64/chrome-headless-shell';
      const { tarPath, jsonPath } = makeReleaseTarball(root, targetId, key, {
        extraFiles: {
          [executable]: '#!/bin/sh\n',
          'server/browser/smoke.js': 'console.log("chromium-headless-ok");\n',
          'deploy/environment/outpost-ctl.mjs': '#!/bin/sh\n# new ctl v2\n',
          'deploy/environment/outpost-native-chromium.apparmor': 'profile outpost-native-chromium /x flags=(unconfined) {\n  userns,\n}\n',
        },
        executables: [executable],
      });
      mkdirSync(join(root, 'proc/sys/kernel'), { recursive: true });
      writeFileSync(join(root, 'proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n');
      const appArmorProfile = join(root, 'etc/apparmor.d/outpost-native-chromium');
      let appArmorLoaded = false;

      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.tar.gz'), readFileSync(tarPath));
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.json'), readFileSync(jsonPath));

      let browserChecked = false;
      let activeRelease = oldReleaseId;
      let drainAuth = null;

      const ctrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        verifyHost: true,
        hostRoot: root,
        quiet: true,
        sleep: async () => {},
        healthTimeoutMs: 5000,
        stableWindowMs: 0,
        exec: (cmd, args) => {
          if (cmd === '/usr/sbin/apparmor_parser') {
            assert.deepEqual(args, ['-r', appArmorProfile]);
            assert.match(readFileSync(appArmorProfile, 'utf8'), /userns,/);
            appArmorLoaded = true;
          }
          if (cmd === '/usr/sbin/runuser') {
            assert.equal(appArmorLoaded, true, 'AppArmor profile must load before the Chromium smoke test');
            assert.deepEqual(args.slice(0, 5), ['-u', 'outpost-coord', '--', '/usr/bin/env', '-i']);
            assert.match(args.at(-1), /\.staging-[^/]+\/server\/browser\/smoke\.js$/);
            browserChecked = true;
          }
          if (cmd === '/usr/bin/systemctl') {
            if (args[0] === 'restart') {
              activeRelease = readlinkSync(join(paths.prefix, 'current')).split('/').pop();
              return { status: 0, stdout: '', stderr: '' };
            }
            if (args[0] === 'show') {
              return { status: 0, stdout: 'ActiveState=active\nSubState=running\nMainPID=4242\nNRestarts=0\n', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
          }
          if (cmd === '/bin/chmod') {
            return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ method, port, path, headers }) => {
          if (method === 'POST' && port === 4518 && path === '/internal/drain') {
            assert.equal(browserChecked, true);
            drainAuth = headers.Authorization;
            return { status: 200, json: { idle: true } };
          }
          if (method === 'GET' && port === 4518 && path === '/v2/environment') {
            return { status: 200, json: { runtime: { release: activeRelease } } };
          }
          if (method === 'POST' && port === 4520 && path === '/v1') {
            return { status: 200, json: { releaseId: activeRelease } };
          }
          if (method === 'GET' && port === 4519 && path === '/health') {
            return { status: 200, json: { ready: true, host: 'local' } };
          }
          return { status: 404, json: {} };
        },
      });

      const result = await ctrl.apply({ fromIncoming: true });
      assert.equal(result.state, 'succeeded');
      assert.equal(result.currentRelease, targetId);
      assert.equal(result.previousRelease, oldReleaseId);
      assert.equal(result.error, null);
      assert.equal(drainAuth, `Bearer ${'d'.repeat(64)}`);
      assert.equal(appArmorLoaded, true);
      assert.equal(readlinkSync(join(paths.prefix, 'current')), join(paths.prefix, 'releases', targetId));
      assert.equal(readlinkSync(join(paths.prefix, 'previous')), join(paths.prefix, 'releases', oldReleaseId));
      assert.equal(JSON.parse(readFileSync(join(paths.configDir, 'installation.json'), 'utf8')).release, targetId);
      assert.match(readFileSync(paths.ctlBin, 'utf8'), /new ctl v2/);
      assert.equal(existsSync(join(paths.dataDir, 'update/incoming/incoming.tar.gz')), false);
      assert.equal(lstatSync(join(paths.prefix, 'releases', targetId, 'node_modules/.bin/zod')).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(paths.prefix, 'releases', targetId, 'node_modules/.bin/zod')), '../zod/index.js');

      assert.equal(existsSync(join(paths.chromePolicyDir, 'outpost.json')), false);
      assert.equal(lstatSync(join(paths.prefix, 'releases', targetId, executable)).mode & 0o111, 0o111);

      // Updater units refreshed during selfUpdateCtl.
      assert.ok(readFileSync(join(paths.unitDir, 'outpost-update.service'), 'utf8').includes('TimeoutStartSec=900'));
      assert.ok(readFileSync(join(paths.unitDir, 'outpost-rollback.service'), 'utf8').includes('TimeoutStartSec=300'));

      // Max 3 releases retained.
      const remaining = ctrl.status().releases;
      assert.equal(remaining.length, 3);
      assert.ok(remaining.includes(targetId));
      assert.ok(remaining.includes(oldReleaseId));

      const coordUnit = readFileSync(join(paths.unitDir, 'outpost-native-coordinator.service'), 'utf8');
      assert.ok(coordUnit.includes(`${paths.prefix}/current/server/main.js`));
      assert.ok(coordUnit.includes(`${paths.dataDir}/update/incoming`));
      assert.ok(!coordUnit.includes(`${paths.dataDir}/update `));
      assert.ok(coordUnit.includes('StartLimitIntervalSec=120'));
      assert.ok(coordUnit.includes('StartLimitBurst=5'));
      assert.ok(coordUnit.includes('NoNewPrivileges=no'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports missing browser dependencies without draining or restarting an enabled server', async () => {
    const key = makePublisherKey();
    const { root, paths, oldReleaseId } = makeSandbox(key);
    try {
      writeFileSync(join(paths.configDir, 'coordinator.env'), 'OUTPOST_BROWSER_ENABLED=true\n');
      const { tarPath, jsonPath } = makeReleaseTarball(root, 'host-22222222222222222222', key);
      const commands = [];
      const ctrl = createController({
        paths,
        requireRoot: false,
        verifyHost: true,
        hostRoot: root,
        quiet: true,
        exec: (cmd, args) => {
          commands.push([cmd, ...args]);
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async () => assert.fail('An update with missing dependencies must not drain the server'),
      });

      const result = await ctrl.apply({ tarballPath: tarPath, manifestPath: jsonPath });
      assert.equal(result.state, 'failed');
      assert.match(result.error, /Browser dependencies missing: .*pinned Chromium/);
      assert.equal(ctrl.status().error, result.error);
      assert.equal(readlinkSync(join(paths.prefix, 'current')), join(paths.prefix, 'releases', oldReleaseId));
      assert.equal(existsSync(paths.chromePolicyDir), false);
      assert.equal(commands.some(([cmd, action]) => cmd === '/usr/bin/systemctl' && action === 'restart'), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('S-01/S-02: rejects symlinked and hardlinked incoming files and symlinked history.log without leaking target bytes', async () => {
    const key = makePublisherKey();
    const { root, paths } = makeSandbox(key);
    try {
      const targetId = 'host-22222222222222222222';
      const { tarPath, jsonPath } = makeReleaseTarball(root, targetId, key);
      const secretFile = join(root, 'root-secret.txt');
      writeFileSync(secretFile, 'TOP_SECRET_ROOT_PASSWORD_DO_NOT_LEAK\n');
      const appendTarget = join(root, 'etc-crontab-mock');
      writeFileSync(appendTarget, '# original\n');

      // Plant symlink at history.log — log() must refuse O_NOFOLLOW and leave appendTarget untouched.
      symlinkSync(appendTarget, join(paths.dataDir, 'update/history.log'));

      const ctrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        sleep: async () => {},
        exec: () => ({ status: 0, stdout: '', stderr: '' }),
        httpRequest: async () => ({ status: 200, json: {} }),
      });

      // 1. Symlinked incoming.tar.gz must be rejected.
      symlinkSync(tarPath, join(paths.dataDir, 'update/incoming/incoming.tar.gz'));
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.json'), readFileSync(jsonPath));
      const resSymTar = await ctrl.apply({ fromIncoming: true });
      assert.equal(resSymTar.state, 'failed');
      assert.match(resSymTar.error, /ELOOP|symlink/i);
      assert.equal(readFileSync(appendTarget, 'utf8'), '# original\n', 'history.log symlink target must not be modified');

      // 2. Symlinked incoming.json pointing to root secret must be rejected without leaking bytes into status.json.
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.tar.gz'), readFileSync(tarPath));
      symlinkSync(secretFile, join(paths.dataDir, 'update/incoming/incoming.json'));
      const resSymJson = await ctrl.apply({ fromIncoming: true });
      assert.equal(resSymJson.state, 'failed');
      const statusRaw = readFileSync(join(paths.dataDir, 'update/status.json'), 'utf8');
      assert.ok(!statusRaw.includes('TOP_SECRET_ROOT_PASSWORD_DO_NOT_LEAK'));

      // 3. Malformed incoming.json must not leak raw file contents in status.json.
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.tar.gz'), readFileSync(tarPath));
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.json'), 'LEAK_CANARY_TOKEN_987654321');
      const resBadJson = await ctrl.apply({ fromIncoming: true });
      assert.equal(resBadJson.state, 'failed');
      assert.ok(!readFileSync(join(paths.dataDir, 'update/status.json'), 'utf8').includes('LEAK_CANARY_TOKEN_987654321'));

      // 4. Hardlinked incoming.tar.gz (nlink === 2) must be rejected before signature verification.
      const backing = join(paths.dataDir, 'update/incoming/backing.tar.gz');
      writeFileSync(backing, readFileSync(tarPath));
      linkSync(backing, join(paths.dataDir, 'update/incoming/incoming.tar.gz'));
      writeFileSync(join(paths.dataDir, 'update/incoming/incoming.json'), readFileSync(jsonPath));
      const resHardlink = await ctrl.apply({ fromIncoming: true });
      assert.equal(resHardlink.state, 'failed');
      assert.match(resHardlink.error, /hardlink|nlink=2/i);
      assert.equal(readFileSync(appendTarget, 'utf8'), '# original\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('S-04: rejects hardlinks, device nodes, FIFOs, escaping symlinks, non-node_modules symlinks, and uncompressed bombs', async () => {
    const work = mkdtempSync(join(tmpdir(), 'outpost-tar-sec-'));
    try {
      const cases = [
        ['hardlink', [{ name: 'a.txt', data: 'ok' }, { name: 'b.txt', typeflag: '1', linkname: 'a.txt' }], /Unsafe or unsupported tar member type '1'/],
        ['char-device', [{ name: 'dev-null', typeflag: '3' }], /Unsafe or unsupported tar member type '3'/],
        ['block-device', [{ name: 'dev-sda', typeflag: '4' }], /Unsafe or unsupported tar member type '4'/],
        ['fifo', [{ name: 'pipe', typeflag: '6' }], /Unsafe or unsupported tar member type '6'/],
        ['symlink-outside-node_modules', [{ name: 'deploy/environment/outpost-ctl.mjs', typeflag: '2', linkname: '../evil.mjs' }], /outside node_modules/i],
        ['symlink-escaping-node_modules', [{ name: 'node_modules/.bin/esc', typeflag: '2', linkname: '../../../etc/passwd' }], /escapes node_modules/i],
        ['symlink-absolute', [{ name: 'node_modules/.bin/abs', typeflag: '2', linkname: '/etc/passwd' }], /Unsafe archive symlink target/i],
        ['parent-conflict', [{ name: 'foo', data: 'file' }, { name: 'foo/bar.txt', data: 'nested' }], /parent file\/symlink conflict/i],
      ];
      for (const [label, entries, pattern] of cases) {
        const tarPath = join(work, `${label}.tar.gz`);
        writeFileSync(tarPath, buildCraftedTarGz(entries));
        await assert.rejects(() => validateTarballEntries(tarPath), pattern, `Expected rejection for ${label}`);
      }

      // Uncompressed bomb rejected when exceeding maxUncompressedBytes.
      const bombPath = join(work, 'bomb.tar.gz');
      writeFileSync(bombPath, buildCraftedTarGz([{ name: 'big.bin', data: Buffer.alloc(64 * 1024, 0) }]));
      await assert.rejects(
        () => validateTarballEntries(bombPath, { maxUncompressedBytes: 16 * 1024 }),
        /uncompressed size limit/i,
      );

      // Valid internal node_modules relative symlink passes.
      const goodPath = join(work, 'good.tar.gz');
      writeFileSync(goodPath, buildCraftedTarGz([
        { name: 'node_modules/pkg/cli.js', data: 'console.log(1);\n' },
        { name: 'node_modules/.bin/pkg', typeflag: '2', linkname: '../pkg/cli.js' },
      ]));
      const info = await validateTarballEntries(goodPath);
      assert.equal(info.entryCount, 2);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('automatically rolls back and captures journalctl tail when new release fails health checks', async () => {
    const key = makePublisherKey();
    const { root, paths, oldReleaseId } = makeSandbox(key);
    try {
      writeFileSync(join(paths.configDir, 'coordinator.env'), 'OUTPOST_BROWSER_ENABLED=true\n');
      mkdirSync(paths.chromePolicyDir, { recursive: true });
      const policyPath = join(paths.chromePolicyDir, 'outpost.json');
      const previousPolicy = '{"URLBlocklist":["chrome://*"]}\n';
      writeFileSync(policyPath, previousPolicy);
      rmSync(join(paths.prefix, 'releases', oldReleaseId, 'server/main.js'), { force: true });
      const brokenId = 'host-33333333333333333333';
      const { tarPath, jsonPath } = makeReleaseTarball(root, brokenId, key);

      let activeRelease = oldReleaseId;
      let tick = 1000;
      const ctrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        now: () => (tick += 1000),
        sleep: async () => {},
        healthTimeoutMs: 2500,
        stableWindowMs: 0,
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/systemctl') {
            if (args[0] === 'restart') {
              activeRelease = readlinkSync(join(paths.prefix, 'current')).split('/').pop();
              return { status: 0, stdout: '', stderr: '' };
            }
            if (args[0] === 'show') {
              return { status: 0, stdout: 'ActiveState=active\nSubState=running\nMainPID=5000\nNRestarts=0\n', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
          }
          if (cmd === '/usr/bin/journalctl') {
            return { status: 0, stdout: '2026-11-24 SyntaxError: broken boot in new release\n', stderr: '' };
          }
          if (cmd === '/bin/chmod') {
            return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ port, path }) => {
          if (activeRelease === brokenId) {
            return { status: 503, json: {} };
          }
          if (port === 4518 && path === '/v2/environment') return { status: 200, json: { runtime: { release: activeRelease } } };
          if (port === 4520 && path === '/v1') return { status: 200, json: { releaseId: activeRelease } };
          if (port === 4519 && path === '/health') return { status: 200, json: { ready: true, host: 'local' } };
          return { status: 404, json: {} };
        },
      });

      const result = await ctrl.apply({ tarballPath: tarPath, manifestPath: jsonPath });
      assert.equal(result.state, 'rolled_back');
      assert.equal(result.currentRelease, oldReleaseId);
      assert.match(result.error, /Health verification failed/);
      assert.match(result.logTail, /SyntaxError: broken boot/);
      assert.equal(readlinkSync(join(paths.prefix, 'current')), join(paths.prefix, 'releases', oldReleaseId));
      assert.equal(existsSync(join(paths.prefix, 'releases', brokenId)), false);
      assert.equal(readFileSync(policyPath, 'utf8'), previousPolicy);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P-06: detects activating oneshot units in handleTrigger(), prevents concurrent apply via flock, recovers same-release pre-switch failure, auto-reverts failed rollback, and protects previousLink during prune', async () => {
    const key = makePublisherKey();
    const { root, paths, oldReleaseId } = makeSandbox(key, 'host-22222222222222222222');
    try {
      const prevId = 'host-11111111111111111111';
      mkdirSync(join(paths.prefix, 'releases', prevId, 'server'), { recursive: true });
      writeFileSync(join(paths.prefix, 'releases', prevId, 'server/main.js'), 'console.log("prev");\n');
      symlinkSync(join(paths.prefix, 'releases', prevId), join(paths.prefix, 'previous'));

      // 1. handleTrigger() detects ActiveState=activating for Type=oneshot units.
      let mockStates = 'activating\ninactive\n';
      const startedUnits = [];
      const triggerCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/systemctl' && args[0] === 'show') return { status: 0, stdout: mockStates, stderr: '' };
          if (cmd === '/usr/bin/systemctl' && args[0] === 'start') { startedUnits.push(args.at(-1)); return { status: 0, stdout: '', stderr: '' }; }
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(triggerCtrl.handleTrigger('{"action":"rm -rf /"}\n'), { ok: false, error: 'invalid_action' });
      assert.deepEqual(triggerCtrl.handleTrigger('{"action":"apply"}\n'), { ok: false, error: 'update_in_progress' });
      mockStates = 'inactive\nactivating\n';
      assert.deepEqual(triggerCtrl.handleTrigger('{"action":"rollback"}\n'), { ok: false, error: 'update_in_progress' });
      mockStates = 'inactive\ninactive\n';
      assert.deepEqual(triggerCtrl.handleTrigger('{"action":"apply"}\n'), { ok: true, started: true, action: 'apply' });
      assert.deepEqual(startedUnits, ['outpost-update.service']);

      // 2. Concurrent apply() invocations cannot break the kernel flock lock.
      let releaseFirstDrain;
      const drainEntered = new Promise(resolve => { releaseFirstDrain = resolve; });
      let unblockFirst;
      const waitDrain = new Promise(resolve => { unblockFirst = resolve; });
      const { tarPath: sameTar, jsonPath: sameJson } = makeReleaseTarball(root, oldReleaseId, key, {
        extraFiles: { 'marker.txt': 'new-unverified' },
      });
      writeFileSync(join(paths.prefix, 'releases', oldReleaseId, 'marker.txt'), 'original-live');

      let cancelDrainCalled = false;
      const concurrentCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        drainTimeoutMs: 50,
        healthTimeoutMs: 50,
        stableWindowMs: 0,
        sleep: async () => new Promise(r => setTimeout(r, 10)),
        exec: (cmd, args) => {
          if (cmd === '/bin/chmod') return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ path }) => {
          if (path === '/internal/drain') {
            releaseFirstDrain();
            await waitDrain;
            return { status: 200, json: { idle: false } };
          }
          if (path === '/internal/drain/cancel') {
            cancelDrainCalled = true;
            return { status: 200, json: { draining: false } };
          }
          return { status: 200, json: {} };
        },
      });

      const firstRun = concurrentCtrl.apply({ tarballPath: sameTar, manifestPath: sameJson });
      await drainEntered;
      // While firstRun holds flock, both handleTrigger() and a second apply() must report busy!
      assert.deepEqual(triggerCtrl.handleTrigger('{"action":"apply"}\n'), { ok: false, error: 'update_in_progress' });
      await assert.rejects(() => concurrentCtrl.apply({ tarballPath: sameTar, manifestPath: sameJson }), /already running|update\.lock/i);

      // Force a pre-switch failure after drain by aborting during unit write -> test same-release replacedBackup restoration + cancelSoftDrain!
      unblockFirst();
      await firstRun; // finishes or fails (mock systemctl show fails in health check); let's test pre-switch failure explicitly next.

      // 3. Explicit pre-switch failure on same-release re-deploy restores replacedBackup into releaseDir and cancels soft drain.
      writeFileSync(join(paths.prefix, 'releases', oldReleaseId, 'marker.txt'), 'original-live-v2');
      cancelDrainCalled = false;
      const preSwitchCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        sleep: async () => {},
        exec: (cmd, args) => {
          if (cmd === '/bin/chmod') return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ path }) => {
          if (path === '/internal/drain') {
            // Simulate softDrain returning ok on first call, then failing before switch!
            return { status: 200, json: { idle: true } };
          }
          if (path === '/internal/drain/cancel') {
            cancelDrainCalled = true;
            return { status: 200, json: { draining: false } };
          }
          return { status: 200, json: {} };
        },
      });
      // Test pre-switch failure during softDrain itself (throw before switched=true).
      const preSwitchThrowCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        sleep: async () => { throw new Error('simulated pre-switch abort'); },
        exec: (cmd, args) => {
          if (cmd === '/bin/chmod') return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ path }) => {
          if (path === '/internal/drain') return { status: 200, json: { idle: false } };
          if (path === '/internal/drain/cancel') { cancelDrainCalled = true; return { status: 200, json: { draining: false } }; }
          return { status: 200, json: {} };
        },
      });
      const preFail = await preSwitchThrowCtrl.apply({ tarballPath: sameTar, manifestPath: sameJson });
      assert.equal(preFail.state, 'failed');
      assert.equal(cancelDrainCalled, true, 'Pre-switch abort must cancel soft drain');
      assert.equal(
        readFileSync(join(paths.prefix, 'releases', oldReleaseId, 'marker.txt'), 'utf8'),
        'original-live-v2',
        'Pre-switch failure on same-release re-deploy must restore replacedBackup',
      );
      void preSwitchCtrl;

      // 4. Same-release re-deploy commit must NOT prune previousLink's target!
      for (const extra of ['host-00000000000000000001', 'host-00000000000000000002', 'host-00000000000000000003']) {
        mkdirSync(join(paths.prefix, 'releases', extra), { recursive: true });
      }
      let activeRel = oldReleaseId;
      const redeployCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        sleep: async () => {},
        healthTimeoutMs: 5000,
        stableWindowMs: 0,
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/systemctl') {
            if (args[0] === 'restart') { activeRel = readlinkSync(join(paths.prefix, 'current')).split('/').pop(); return { status: 0, stdout: '', stderr: '' }; }
            if (args[0] === 'show') return { status: 0, stdout: 'ActiveState=active\nSubState=running\nMainPID=7777\nNRestarts=0\n', stderr: '' };
          }
          if (cmd === '/bin/chmod') return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ port, path }) => {
          if (port === 4518 && path === '/v2/environment') return { status: 200, json: { runtime: { release: activeRel } } };
          if (port === 4520 && path === '/v1') return { status: 200, json: { releaseId: activeRel } };
          if (port === 4519 && path === '/health') return { status: 200, json: { ready: true, host: 'local' } };
          return { status: 200, json: { idle: true } };
        },
      });
      const redeployed = await redeployCtrl.apply({ tarballPath: sameTar, manifestPath: sameJson });
      assert.equal(redeployed.state, 'succeeded');
      assert.equal(existsSync(join(paths.prefix, 'releases', prevId)), true, 'pruneReleases must preserve previousLink target');

      // 5. Failed manual rollback automatically restores previously running release.
      let rbActive = oldReleaseId;
      let rbTick = 1000;
      const failRbCtrl = createController({
        paths,
        requireRoot: false,
        chownRoot: false,
        quiet: true,
        now: () => (rbTick += 1000),
        sleep: async () => {},
        healthTimeoutMs: 2500,
        stableWindowMs: 0,
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/systemctl') {
            if (args[0] === 'restart') { rbActive = readlinkSync(join(paths.prefix, 'current')).split('/').pop(); return { status: 0, stdout: '', stderr: '' }; }
            if (args[0] === 'show') return { status: 0, stdout: 'ActiveState=active\nSubState=running\nMainPID=7777\nNRestarts=0\n', stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        httpRequest: async ({ port, path }) => {
          if (rbActive === prevId) return { status: 503, json: {} }; // broken previous release
          if (port === 4518 && path === '/v2/environment') return { status: 200, json: { runtime: { release: rbActive } } };
          if (port === 4520 && path === '/v1') return { status: 200, json: { releaseId: rbActive } };
          if (port === 4519 && path === '/health') return { status: 200, json: { ready: true, host: 'local' } };
          return { status: 200, json: { idle: true } };
        },
      });
      const rbRes = await failRbCtrl.rollback({ force: true });
      assert.equal(rbRes.state, 'failed');
      assert.match(rbRes.stage, /automatically restored/i);
      assert.equal(rbRes.currentRelease, oldReleaseId);
      assert.equal(readlinkSync(join(paths.prefix, 'current')), join(paths.prefix, 'releases', oldReleaseId));

      // 6. Successful manual rollback works as expected.
      const okRb = await redeployCtrl.rollback({ force: true });
      assert.equal(okRb.state, 'succeeded');
      assert.equal(okRb.currentRelease, prevId);
      assert.equal(okRb.previousRelease, oldReleaseId);
      assert.equal(readlinkSync(join(paths.prefix, 'current')), join(paths.prefix, 'releases', prevId));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders static systemd units pointing at update/incoming, bounded restarts, and updater socket units with 900s/300s timeouts', () => {
    const svc = renderServiceUnits({
      prefix: '/opt/outpost-native',
      configDir: '/etc/outpost-native',
      dataDir: '/var/lib/outpost-native',
      fullControl: true,
      useCompiled: true,
      browser: false,
    });
    assert.ok(svc['outpost-native-coordinator.service'].includes('ExecStart=/opt/outpost-native/runtimes/node/bin/node /opt/outpost-native/current/server/main.js'));
    assert.ok(svc['outpost-native-coordinator.service'].includes('/var/lib/outpost-native/update/incoming /run/outpost-updater'));
    assert.ok(svc['outpost-native-coordinator.service'].includes('NoNewPrivileges=yes'));
    assert.ok(svc['outpost-native-coordinator.service'].includes('StartLimitIntervalSec=120'));
    assert.ok(svc['outpost-native-coordinator.service'].includes('StartLimitBurst=5'));
    assert.ok(svc['outpost-native-worker.service'].includes('ExecStart=/opt/outpost-native/runtimes/node/bin/node /opt/outpost-native/current/server/pi-worker/main.js'));
    assert.ok(svc['outpost-native-host.service'].includes('ExecStart=/opt/outpost-native/runtimes/node/bin/node /opt/outpost-native/current/deploy/agent/host-executor.mjs'));

    const svcBrowser = renderServiceUnits({
      prefix: '/opt/outpost-native',
      configDir: '/etc/outpost-native',
      dataDir: '/var/lib/outpost-native',
      fullControl: false,
      useCompiled: true,
      browser: true,
    });
    assert.ok(svcBrowser['outpost-native-coordinator.service'].includes('NoNewPrivileges=no'));
    assert.ok(svcBrowser['outpost-native-worker.service'].includes('NoNewPrivileges=yes'));

    const upd = renderUpdaterUnits();
    assert.ok(upd['outpost-updater.socket'].includes('ListenStream=/run/outpost-updater/control.sock'));
    assert.ok(upd['outpost-updater.socket'].includes('SocketGroup=outpost-coord'));
    assert.ok(upd['outpost-update.service'].includes('ExecStart=/usr/local/bin/outpost-ctl apply --from-incoming'));
    assert.ok(upd['outpost-update.service'].includes('TimeoutStartSec=900'));
    assert.ok(upd['outpost-rollback.service'].includes('ExecStart=/usr/local/bin/outpost-ctl rollback'));
    assert.ok(upd['outpost-rollback.service'].includes('TimeoutStartSec=300'));
  });
});
