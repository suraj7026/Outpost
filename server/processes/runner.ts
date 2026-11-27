import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { requireThat } from '../core/contracts.js';
import type { Gate } from '../policy/trust.js';
import { Workspace } from '../artifacts/files.js';
import { registerBuiltin, classifyCommand } from '../policy/auto-policy.js';
export const CommandInput = z.strictObject({ argv: z.array(z.string().max(8192)).min(1).max(128), cwd: z.string().default('.'), timeoutMs: z.number().int().min(100).max(300000).default(30000) });
const commandPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export async function resolveExecutable(name: string): Promise<string> {
  if (name.startsWith('/')) return name;
  requireThat(!name.includes('/') && name.length > 0,'absolute_executable_required');
  for (const directory of commandPath.split(':')) {
    const path = join(directory,name);
    try { await access(path,constants.X_OK); return path; } catch { /* Try the next fixed PATH entry. */ }
  }
  throw new Error(`executable_not_found: ${name}`);
}
export interface CommandResult { exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean; outputLimitReached: boolean }
export async function execute(argv: string[], cwd: string, signal: AbortSignal, timeoutMs = 30000, outputLimit = 2*1024*1024): Promise<CommandResult> {
  requireThat(argv.length > 0 && argv[0]?.startsWith('/'),'absolute_executable_required');
  requireThat(!signal.aborted,'cancelled');
  return new Promise((resolve,reject) => {
    const child = spawn(argv[0]!,argv.slice(1),{ cwd,env: { PATH: commandPath,HOME: cwd,LANG: 'C.UTF-8' },detached: true,stdio: ['ignore','pipe','pipe'] });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '', stderr = '', bytes = 0, timedOut = false, cancelled = false, outputLimitReached = false;
    let exited = false, settled = false;
    let exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let closeGraceTimer: NodeJS.Timeout | undefined;
    const kill = (name: NodeJS.Signals) => {
      if (child.pid && !exited) {
        try { process.kill(-child.pid,name); } catch { /* Process group already exited. */ }
      }
    };
    const stop = () => { kill('SIGTERM'); killTimer ??= setTimeout(() => kill('SIGKILL'),500); };
    const abort = () => { cancelled = true; stop(); };
    const timer = setTimeout(() => { timedOut = true; stop(); },timeoutMs);
    signal.addEventListener('abort',abort,{ once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      signal.removeEventListener('abort',abort);
    };
    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      cleanup();
      resolve({ exitCode: code, signal: sig, stdout, stderr, timedOut, cancelled, outputLimitReached });
    };
    const capture = (chunk: Buffer, error: boolean) => {
      const available = Math.max(0,outputLimit-bytes); bytes += chunk.length;
      if (available > 0) {
        const slice = chunk.subarray(0,available);
        if (error) stderr += stderrDecoder.write(slice); else stdout += stdoutDecoder.write(slice);
      }
      if (bytes > outputLimit) { outputLimitReached = true; stop(); }
    };
    child.stdout.on('data',(chunk: Buffer) => capture(chunk,false)); child.stderr.on('data',(chunk: Buffer) => capture(chunk,true));
    child.stdout.on('error',() => {}); child.stderr.on('error',() => {});
    child.on('error',error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on('exit',(code,sig) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      clearTimeout(timer);
      // Allow buffered stdio to flush briefly, then destroy inherited grandchild FDs so background children cannot hang.
      closeGraceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(exitCode, exitSignal);
      }, 250);
    });
    child.on('close',(code,sig) => {
      exited = true;
      finish(code ?? exitCode, sig ?? exitSignal);
    });
  });
}
export function registerCommands(gate: Gate, workspace: Workspace, executables: Set<string>, unrestricted = false) {
  registerBuiltin(gate, 'command.run',{ version: 1,effects: ['unknown'],inputSchema: z.toJSONSchema(CommandInput),description: 'Runs argv in the task workspace as the non-root coordinator user. In full-control installations bare executable names resolve against a fixed system PATH. For shell syntax use argv ["/bin/bash", "-lc", "your shell command"] and cwd ".". This is not root host execution; use host.execute for Docker, system services and host filesystem operations.',parse: value => CommandInput.parse(value),target: args => `workspace:${String(args.cwd)}`,
    execute: async (args,signal) => {
      const input = CommandInput.parse(args); requireThat(unrestricted || executables.has(input.argv[0]!), 'executable_not_enrolled');
      const cwd = input.cwd === '.' ? workspace.root : workspace.path(input.cwd);
      const argv = unrestricted ? [await resolveExecutable(input.argv[0]!),...input.argv.slice(1)] : input.argv;
      return { ...await execute(argv,cwd,signal,input.timeoutMs) };
    } }, args => {
      const input = CommandInput.parse(args);
      requireThat(unrestricted || executables.has(input.argv[0]!), 'executable_not_enrolled');
      if (input.cwd !== '.') workspace.path(input.cwd);
      return classifyCommand(args);
    });
}
