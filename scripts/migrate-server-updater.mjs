#!/usr/bin/env node
/**
 * One-shot migration of an existing live Outpost Linux server to the v2 updater,
 * followed by deploying the fresh prebuilt v2 release.
 *
 * Preserves all tasks, chats, sessions, credentials, paired devices, and Chrome profiles.
 *
 * Usage:
 *   node scripts/migrate-server-updater.mjs user@host [--port 22] [--identity PATH] [--no-deploy] [--force]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildHostRelease } from './package-host-release.mjs';
import { loadSigningKey, rawPublicKey, signBundles } from './sign-releases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', short: 'p' },
    identity: { type: 'string', short: 'i' },
    'no-deploy': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
});

const target = positionals[0];
if (!target) {
  console.error('Usage: node scripts/migrate-server-updater.mjs user@host [--port 22] [--identity PATH] [--no-deploy] [--force]');
  process.exit(2);
}

const key = loadSigningKey();
const publisherPublicKey = rawPublicKey(key);
const scpArgs = [];
const sshArgs = [];
if (values.port) { scpArgs.push('-P', values.port); sshArgs.push('-p', values.port); }
if (values.identity) { scpArgs.push('-i', values.identity); sshArgs.push('-i', values.identity); }

const outDir = mkdtempSync(join(tmpdir(), 'outpost-migrate-v2-'));
try {
  const migrateScript = join(root, 'deploy/environment/migrate_v2_updater.py');
  const ctlScript = join(root, 'deploy/environment/outpost-ctl.mjs');

  let releaseMeta = null;
  if (!values['no-deploy']) {
    console.log('1/4 Building and signing prebuilt v2 server release...');
    releaseMeta = buildHostRelease({ outputDir: outDir });
    signBundles(outDir, key);
  }

  console.log(`2/4 Uploading migration script and outpost-ctl to ${target}...`);
  execFileSync('scp', [...scpArgs, migrateScript, `${target}:/tmp/outpost-migrate-v2.py`], { stdio: 'inherit' });
  execFileSync('scp', [...scpArgs, ctlScript, `${target}:/tmp/outpost-ctl.mjs`], { stdio: 'inherit' });

  if (releaseMeta) {
    console.log(`3/4 Uploading ${releaseMeta.id} (${(releaseMeta.size / 1024 / 1024).toFixed(2)} MiB)...`);
    execFileSync('scp', [...scpArgs, join(outDir, 'host-release.tar.gz'), `${target}:/tmp/outpost-v2-release.tar.gz`], { stdio: 'inherit' });
    execFileSync('scp', [...scpArgs, join(outDir, 'host-release.json'), `${target}:/tmp/outpost-v2-release.json`], { stdio: 'inherit' });
  }

  console.log(`4/4 Running migration${releaseMeta ? ' and applying v2 release' : ''} on ${target}...`);
  const skipRestart = releaseMeta ? '--skip-restart' : '';
  const applyStep = releaseMeta
    ? ` && sudo /usr/local/bin/outpost-ctl apply /tmp/outpost-v2-release.tar.gz --manifest /tmp/outpost-v2-release.json ${values.force ? '--force' : ''}`
    : '';
  const remoteCmd = [
    `sudo /usr/bin/python3 /tmp/outpost-migrate-v2.py --ctl-source /tmp/outpost-ctl.mjs --publisher-key '${publisherPublicKey}' ${skipRestart}${applyStep}`,
    'status=$?',
    'rm -f /tmp/outpost-migrate-v2.py /tmp/outpost-ctl.mjs /tmp/outpost-v2-release.tar.gz /tmp/outpost-v2-release.json',
    'exit $status',
  ].join('; ');
  execFileSync('ssh', ['-t', ...sshArgs, target, remoteCmd], { stdio: 'inherit' });
  console.log('\nServer migration complete. Future updates can be pushed directly from Outpost.app or `node scripts/deploy-server.mjs`.');
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
