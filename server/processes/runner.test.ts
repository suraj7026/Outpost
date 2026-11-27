import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../core/ledger.js';
import { Gate } from '../policy/trust.js';
import { Workspace } from '../artifacts/files.js';
import { id } from '../core/contracts.js';
import { execute, registerCommands, resolveExecutable } from './runner.js';

test('full-control workspace resolves bare tools without relaxing restricted enrollment', async () => {
  assert.match(await resolveExecutable('sh'),/^\//);
  await assert.rejects(resolveExecutable('./sh'),/absolute_executable_required/);
  await assert.rejects(resolveExecutable('outpost-nonexistent-fixture-tool'),/executable_not_found/);
  const root = mkdtempSync(join(tmpdir(),'outpost-commands-')), db = new Ledger(join(root,'ledger.sqlite')), taskId = id();
  try {
    db.put('policy',taskId,0,{ mode: 'full_control' });
    const workspace = new Workspace(join(root,'workspace'));
    const full = new Gate(db); registerCommands(full,workspace,new Set(),true);
    const input = { argv: ['sh','-c','printf full-control'],cwd: '.' };
    const action = await full.propose(taskId,'command.run',input);
    const result = await full.dispatch(action.id);
    assert.equal(result.data.state,'succeeded');
    const restricted = new Gate(db); registerCommands(restricted,workspace,new Set(['/bin/ls']));
    const denied = await restricted.propose(taskId,'command.run',input);
    const failure = await restricted.dispatch(denied.id);
    assert.equal(failure.data.state,'unknown');
    assert.match(JSON.stringify(failure.data),/executable_not_enrolled/);
  } finally { db.close(); rmSync(root,{ recursive: true,force: true }); }
});

test('runner records exit, excludes inherited secrets, bounds output and kills timeout',async () => {
  const signal = new AbortController().signal;
  const success = await execute([process.execPath,'-e','console.log("evidence"); process.exit(3)'],process.cwd(),signal);
  assert.equal(success.exitCode,3); assert.match(success.stdout,/evidence/);
  process.env.OUTPOST_TEST_SECRET = 'never-in-child';
  const env = await execute([process.execPath,'-e','console.log(process.env.OUTPOST_TEST_SECRET)'],process.cwd(),signal);
  assert.equal(env.stdout.trim(),'undefined'); delete process.env.OUTPOST_TEST_SECRET;
  const timeout = await execute([process.execPath,'-e','setInterval(()=>{},100)'],process.cwd(),signal,100);
  assert.equal(timeout.timedOut,true);
  const large = await execute([process.execPath,'-e','console.log("x".repeat(100000))'],process.cwd(),signal,10000,1000);
  assert.equal(large.outputLimitReached,true); assert.equal(Buffer.byteLength(large.stdout),1000);
});

test('runner resolves promptly when a subprocess spawns a detached grandchild holding stdout open and decodes split UTF-8 cleanly', async () => {
  const signal = new AbortController().signal;
  // 1) Background grandchild holding stdout open must not hang runner for 60s.
  const start = Date.now();
  const grandchildScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', process.stdout, process.stderr] });
    child.unref();
    process.stdout.write('parent-done\\n');
    process.exit(0);
  `;
  const bg = await execute([process.execPath, '-e', grandchildScript], process.cwd(), signal, 5000);
  const elapsed = Date.now() - start;
  assert.equal(bg.exitCode, 0);
  assert.equal(bg.timedOut, false);
  assert.match(bg.stdout, /parent-done/);
  assert.ok(elapsed < 3000, `Expected prompt resolution with detached grandchild, took ${elapsed}ms`);

  // 2) Multi-byte UTF-8 sequence split across separate writes must not produce replacement characters.
  const splitUtf8Script = `
    const bytes = Buffer.from('🚀秘密é', 'utf8');
    let i = 0;
    const step = () => {
      if (i >= bytes.length) return;
      process.stdout.write(bytes.subarray(i, i + 1));
      i++;
      setTimeout(step, 5);
    };
    step();
  `;
  const utf8 = await execute([process.execPath, '-e', splitUtf8Script], process.cwd(), signal, 5000);
  assert.equal(utf8.exitCode, 0);
  assert.equal(utf8.stdout, '🚀秘密é');
});
