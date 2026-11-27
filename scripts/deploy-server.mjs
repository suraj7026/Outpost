#!/usr/bin/env node
/**
 * Build a prebuilt server release on this Mac and push it directly to a server via SSH + outpost-ctl.
 *
 * Usage:
 *   node scripts/deploy-server.mjs user@host [--port 22] [--identity ~/.ssh/id_ed25519] [--allow-unsigned] [--force]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildHostRelease } from './package-host-release.mjs';
import { loadSigningKey, signBundles } from './sign-releases.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', short: 'p' },
    identity: { type: 'string', short: 'i' },
    'allow-unsigned': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
});

const target = positionals[0];
if (!target) {
  console.error('Usage: node scripts/deploy-server.mjs user@host [--port 22] [--identity PATH] [--allow-unsigned] [--force]');
  process.exit(2);
}

const outDir = mkdtempSync(join(tmpdir(), 'outpost-deploy-'));
try {
  console.log('1/3 Building prebuilt server release...');
  const meta = buildHostRelease({ outputDir: outDir });
  if (!values['allow-unsigned']) {
    signBundles(outDir, loadSigningKey());
  }
  const tarLocal = join(outDir, 'host-release.tar.gz');
  const jsonLocal = join(outDir, 'host-release.json');
  const remoteBase = `/tmp/outpost-deploy-${meta.id}`;

  const scpArgs = [];
  const sshArgs = [];
  if (values.port) {
    scpArgs.push('-P', values.port);
    sshArgs.push('-p', values.port);
  }
  if (values.identity) {
    scpArgs.push('-i', values.identity);
    sshArgs.push('-i', values.identity);
  }

  console.log(`2/3 Uploading ${meta.id} (${(meta.size / 1024 / 1024).toFixed(2)} MiB) to ${target}...`);
  const remoteTar = `${remoteBase}.tar.gz`;
  const remoteJson = `${remoteBase}.json`;
  execFileSync('scp', [...scpArgs, tarLocal, `${target}:${remoteTar}`], { stdio: 'inherit' });
  execFileSync('scp', [...scpArgs, jsonLocal, `${target}:${remoteJson}`], { stdio: 'inherit' });

  const ctlFlags = [
    values['allow-unsigned'] ? '--allow-unsigned' : '',
    values.force ? '--force' : '',
  ].filter(Boolean).join(' ');

  console.log(`3/3 Applying release on ${target} via outpost-ctl...`);
  const cmd = `sudo /usr/local/bin/outpost-ctl apply ${remoteTar} --manifest ${remoteJson} ${ctlFlags}; status=$?; rm -f ${remoteTar} ${remoteJson}; exit $status`;
  execFileSync('ssh', ['-t', ...sshArgs, target, cmd], { stdio: 'inherit' });
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
