import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const MIN_VIEWPORT_WIDTH = 480;
export const MAX_VIEWPORT_WIDTH = 1920;
export const MIN_VIEWPORT_HEIGHT = 400;
export const MAX_VIEWPORT_HEIGHT = 1200;
const XVFB_CANVAS_WIDTH = 1920;
const XVFB_CANVAS_HEIGHT = 1200;
const MAX_CUSTOM_XRANDR_MODES = 4;

const OPENBOX_RC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>yes</maximized>
      <focus>yes</focus>
    </application>
  </applications>
</openbox_config>
`;

const OPENBOX_CLIPPED_RC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>no</maximized>
      <position force="yes">
        <x>0</x>
        <y>0</y>
      </position>
      <focus>yes</focus>
    </application>
  </applications>
</openbox_config>
`;

export function clampViewport(width: number, height: number): { width: number; height: number } {
  const w = Math.max(MIN_VIEWPORT_WIDTH, Math.min(MAX_VIEWPORT_WIDTH, Math.trunc(width)));
  const h = Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, Math.trunc(height)));
  return { width: w - (w % 2), height: h - (h % 2) };
}

export function whichBinary(name: string, pathEnv = process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'): string | null {
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // Try next directory
    }
  }
  return null;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryClaimLockfile(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      try {
        const content = readFileSync(lockPath, 'utf8').trim();
        const ownerPid = /^\d+$/.test(content) ? Number(content) : -1;
        if (ownerPid > 0 && pidAlive(ownerPid)) return false;
        const st = statSync(lockPath);
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
        unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function reserveDisplay(minNum = 99, maxNum = 199): { display: number; lockPath: string } {
  const baseDir = tmpdir();
  for (let num = minNum; num <= maxNum; num++) {
    const xLock = `/tmp/.X${num}-lock`;
    const xSocket = `/tmp/.X11-unix/X${num}`;
    if (existsSync(xLock)) {
      try {
        const pid = Number(readFileSync(xLock, 'utf8').trim());
        if (pidAlive(pid)) continue;
      } catch {
        continue;
      }
    }
    if (existsSync(xSocket) && !existsSync(xLock)) continue;
    const lockPath = join(baseDir, `.outpost-display-${num}.lock`);
    if (tryClaimLockfile(lockPath)) return { display: num, lockPath };
  }
  throw new Error('No free X11 display numbers available');
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr !== 'string' ? addr.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('Failed to allocate loopback port'))));
    });
  });
}

function encodeXauthRecord(family: number, address: Buffer, displayBuf: Buffer, cookie: Buffer): Buffer {
  const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const len = (n: number) => {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(n, 0);
    return b;
  };
  return Buffer.concat([
    len(family),
    len(address.length),
    address,
    len(displayBuf.length),
    displayBuf,
    len(name.length),
    name,
    len(cookie.length),
    cookie,
  ]);
}

function generateXauthority(authPath: string, display: number): string {
  const cookie = randomBytes(16);
  const cookieHex = cookie.toString('hex');
  writeFileSync(authPath, '', { mode: 0o600 });
  chmodSync(authPath, 0o600);

  const xauthBin = whichBinary('xauth');
  let generated = false;
  if (xauthBin) {
    try {
      execFileSync(xauthBin, ['-f', authPath, 'add', `:${display}`, '.', cookieHex], {
        stdio: 'ignore',
        timeout: 3000,
      });
      generated = existsSync(authPath) && statSync(authPath).size > 0;
    } catch {
      generated = false;
    }
  }
  if (!generated) {
    const hostBuf = Buffer.from(hostname() || 'localhost', 'utf8');
    const dispBuf = Buffer.from(String(display), 'ascii');
    const payload = Buffer.concat([
      encodeXauthRecord(256, hostBuf, dispBuf, cookie), // FamilyLocal
      encodeXauthRecord(65535, Buffer.alloc(0), dispBuf, cookie), // FamilyWild
    ]);
    writeFileSync(authPath, payload, { mode: 0o600 });
  }
  chmodSync(authPath, 0o600);
  return authPath;
}

function xrandrHasMode(output: string, modeName: string): boolean {
  const escaped = modeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escaped}\\b`, 'm').test(output);
}

async function waitForPath(path: string, timeoutMs: number, proc: ChildProcess, getStderr: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    if (proc.exitCode !== null) {
      const detail = getStderr();
      throw new Error(`Process exited prematurely with code ${proc.exitCode}${detail ? `: ${detail}` : ''}`);
    }
    await delay(50);
  }
  const detail = getStderr();
  throw new Error(`Timed out waiting for ${path}${detail ? ` (${detail})` : ''}`);
}

async function waitForPort(port: number, timeoutMs: number, proc: ChildProcess, getStderr: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const detail = getStderr();
      throw new Error(`Process exited prematurely with code ${proc.exitCode}${detail ? `: ${detail}` : ''}`);
    }
    const ok = await new Promise<boolean>(resolve => {
      const sock = createConnection({ host: '127.0.0.1', port });
      sock.setTimeout(200);
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('timeout', () => { sock.destroy(); resolve(false); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });
    if (ok) return;
    await delay(50);
  }
  const detail = getStderr();
  throw new Error(`Timed out waiting for 127.0.0.1:${port}${detail ? ` (${detail})` : ''}`);
}

export interface VirtualDisplayOptions {
  width: number;
  height: number;
  enableVnc: boolean;
  env: Record<string, string>;
}

export interface VirtualDisplayInfo {
  display: number;
  xauthorityPath: string;
  vncPort: number;
  vncSocketPath?: string;
  vncPasswordFile?: string;
  width: number;
  height: number;
  backend: 'xvnc' | 'xvfb';
  resizable: boolean;
}

/** Supervises an authenticated per-session Xvnc (or Xvfb + x11vnc) + openbox display on Linux. */
export class VirtualDisplay {
  private procs: { name: string; proc: ChildProcess; stderr: string[] }[] = [];
  private runtimeDir: string | null = null;
  private lockPath: string | null = null;
  private x11vncBin: string | null = null;
  private customModes: string[] = [];
  private exitListeners: (() => void)[] = [];
  private stopped = false;

  readonly info: VirtualDisplayInfo;
  private baseEnv: Record<string, string>;

  private constructor(info: VirtualDisplayInfo, baseEnv: Record<string, string>) {
    this.info = info;
    this.baseEnv = baseEnv;
  }

  private static selectBackend(enableVnc: boolean, pathEnv?: string): {
    backend: 'xvnc' | 'xvfb';
    xvncBin: string | null;
    xvfbBin: string | null;
    x11vncBin: string | null;
  } {
    const override = (process.env.OUTPOST_VNC_BACKEND ?? '').trim().toLowerCase();
    const xvncBin = whichBinary('Xvnc', pathEnv);
    const xvfbBin = whichBinary('Xvfb', pathEnv);
    const x11vncBin = whichBinary('x11vnc', pathEnv);

    if (override === 'xvnc') {
      if (!xvncBin) throw new Error('Xvnc (tigervnc-standalone-server) is not installed');
      return { backend: 'xvnc', xvncBin, xvfbBin: null, x11vncBin: null };
    }
    if (override === 'xvfb') {
      if (!xvfbBin) throw new Error('Xvfb is not installed');
      if (enableVnc && !x11vncBin) throw new Error('x11vnc is not installed');
      return { backend: 'xvfb', xvncBin: null, xvfbBin, x11vncBin };
    }
    if (enableVnc && xvncBin) return { backend: 'xvnc', xvncBin, xvfbBin: null, x11vncBin: null };
    if (xvfbBin) {
      if (enableVnc && !x11vncBin) throw new Error('x11vnc is not installed');
      return { backend: 'xvfb', xvncBin: null, xvfbBin, x11vncBin };
    }
    if (xvncBin) return { backend: 'xvnc', xvncBin, xvfbBin: null, x11vncBin: null };
    throw new Error('Neither Xvnc nor Xvfb is installed');
  }

  static async start(options: VirtualDisplayOptions): Promise<VirtualDisplay> {
    const { width, height } = clampViewport(options.width, options.height);
    const pathEnv = options.env.PATH ?? process.env.PATH;
    const openboxBin = whichBinary('openbox', pathEnv);
    if (!openboxBin) throw new Error('openbox is not installed');
    const selected = VirtualDisplay.selectBackend(options.enableVnc, pathEnv);

    const runtimeDir = mkdtempSync(join(tmpdir(), 'outpost-x11-'));
    chmodSync(runtimeDir, 0o700);
    const rcPath = join(runtimeDir, 'openbox-rc.xml');
    writeFileSync(rcPath, selected.backend === 'xvnc' ? OPENBOX_RC_XML : OPENBOX_CLIPPED_RC_XML, { mode: 0o600 });

    const { display, lockPath } = reserveDisplay();
    const xauthorityPath = generateXauthority(join(runtimeDir, 'Xauthority'), display);
    const env: Record<string, string> = {
      PATH: pathEnv ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      LANG: options.env.LANG ?? 'C.UTF-8',
      ...options.env,
      DISPLAY: `:${display}`,
      XAUTHORITY: xauthorityPath,
    };

    const instance = new VirtualDisplay(
      {
        display,
        xauthorityPath,
        vncPort: 0,
        width,
        height,
        backend: selected.backend,
        resizable: true,
      },
      env,
    );
    instance.runtimeDir = runtimeDir;
    instance.lockPath = lockPath;
    instance.x11vncBin = selected.x11vncBin;

    try {
      if (selected.backend === 'xvnc') {
        const xvncArgs = [
          `:${display}`,
          '-auth', xauthorityPath,
          '-geometry', `${width}x${height}`,
          '-depth', '24',
          '-AlwaysShared',
          '-AcceptSetDesktopSize=1',
          '-nolisten', 'tcp',
          '-pn',
          '-rfbport', '-1',
        ];
        if (options.enableVnc) {
          const sockPath = join(runtimeDir, 'vnc.sock');
          instance.info.vncSocketPath = sockPath;
          xvncArgs.push('-SecurityTypes', 'None', '-rfbunixpath', sockPath, '-rfbunixmode', '0600');
        }
        const entry = instance.spawnTracked('xvnc', selected.xvncBin!, xvncArgs, env);
        await waitForPath(`/tmp/.X11-unix/X${display}`, 6000, entry.proc, () => entry.stderr.join(' | '));
        if (instance.info.vncSocketPath) {
          await waitForPath(instance.info.vncSocketPath, 6000, entry.proc, () => entry.stderr.join(' | '));
          try { chmodSync(instance.info.vncSocketPath, 0o600); } catch { /* ignore */ }
        }
      } else {
        const canvasW = Math.max(width, XVFB_CANVAS_WIDTH);
        const canvasH = Math.max(height, XVFB_CANVAS_HEIGHT);
        const entry = instance.spawnTracked('xvfb', selected.xvfbBin!, [
          `:${display}`,
          '-auth', xauthorityPath,
          '-screen', '0', `${canvasW}x${canvasH}x24`,
          '-nolisten', 'tcp',
        ], env);
        await waitForPath(`/tmp/.X11-unix/X${display}`, 6000, entry.proc, () => entry.stderr.join(' | '));
      }

      instance.spawnTracked('openbox', openboxBin, ['--config-file', rcPath], env);
      await delay(150);

      if (selected.backend === 'xvfb' && options.enableVnc && selected.x11vncBin) {
        const port = await allocateLoopbackPort();
        const password = randomBytes(6).toString('base64url').slice(0, 8);
        const passwordFile = join(runtimeDir, 'vnc.passwd');
        writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
        chmodSync(passwordFile, 0o600);
        instance.info.vncPort = port;
        instance.info.vncPasswordFile = passwordFile;
        const entry = instance.spawnTracked('x11vnc', selected.x11vncBin, [
          '-display', `:${display}`,
          '-auth', xauthorityPath,
          '-forever',
          '-shared',
          '-rfbport', String(port),
          '-listen', '127.0.0.1',
          '-passwdfile', passwordFile,
          '-noxdamage',
          '-clip', `${width}x${height}+0+0`,
          '-quiet',
        ], env);
        await waitForPort(port, 6000, entry.proc, () => entry.stderr.join(' | '));
      }

      return instance;
    } catch (error) {
      await instance.stop();
      throw error;
    }
  }

  private spawnTracked(name: string, bin: string, args: string[], env: Record<string, string>) {
    const proc = spawn(bin, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    });
    const stderr: string[] = [];
    proc.stderr?.on('data', chunk => {
      const line = String(chunk).trim().slice(0, 256);
      if (line) {
        stderr.push(line);
        if (stderr.length > 24) stderr.shift();
      }
    });
    proc.stderr?.on('error', () => {});
    const entry = { name, proc, stderr };
    this.procs.push(entry);
    proc.once('exit', () => {
      if (this.stopped) return;
      const listeners = this.exitListeners.splice(0);
      for (const listener of listeners) {
        try { listener(); } catch { /* ignore */ }
      }
    });
    return entry;
  }

  get displayEnv(): Record<string, string> {
    return { ...this.baseEnv };
  }

  isAlive(): boolean {
    if (this.stopped || this.procs.length === 0) return false;
    return this.procs.every(entry => entry.proc.exitCode === null && !entry.proc.killed);
  }

  onUnexpectedExit(listener: () => void): void {
    if (this.stopped) return;
    this.exitListeners.push(listener);
  }

  syncGeometry(): { width: number; height: number } {
    if (this.info.backend !== 'xvnc') return { width: this.info.width, height: this.info.height };
    const xrandr = whichBinary('xrandr', this.baseEnv.PATH);
    if (!xrandr) return { width: this.info.width, height: this.info.height };
    try {
      const out = execFileSync(xrandr, ['--current'], {
        env: this.baseEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      });
      const match = /current\s+(\d+)\s*x\s*(\d+)/i.exec(out);
      if (match) {
        const clamped = clampViewport(Number(match[1]), Number(match[2]));
        this.info.width = clamped.width;
        this.info.height = clamped.height;
      }
    } catch {
      // Keep last known dimensions
    }
    return { width: this.info.width, height: this.info.height };
  }

  resize(width: number, height: number): { width: number; height: number } {
    const target = clampViewport(width, height);
    if (this.info.backend === 'xvnc') {
      const live = this.syncGeometry();
      if (live.width === target.width && live.height === target.height) return live;
      const xrandr = whichBinary('xrandr', this.baseEnv.PATH);
      if (xrandr) {
        try {
          const query = execFileSync(xrandr, [], {
            env: this.baseEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 3000,
          });
          let outputName = 'VNC-0';
          for (const line of query.split('\n')) {
            if (line.includes(' connected')) {
              outputName = line.trim().split(/\s+/)[0] || 'VNC-0';
              break;
            }
          }
          const modeName = `${target.width}x${target.height}`;
          let createdNew = false;
          if (!xrandrHasMode(query, modeName)) {
            const clock = ((target.width * target.height * 60) / 1_000_000 * 1.25).toFixed(2);
            execFileSync(xrandr, [
              '--newmode', modeName, clock,
              String(target.width), String(target.width + 16), String(target.width + 48), String(target.width + 96),
              String(target.height), String(target.height + 3), String(target.height + 8), String(target.height + 16),
            ], { env: this.baseEnv, stdio: 'ignore', timeout: 3000 });
            execFileSync(xrandr, ['--addmode', outputName, modeName], { env: this.baseEnv, stdio: 'ignore', timeout: 3000 });
            createdNew = true;
          }
          try {
            execFileSync(xrandr, ['--output', outputName, '--mode', modeName], { env: this.baseEnv, stdio: 'ignore', timeout: 3000 });
          } catch {
            execFileSync(xrandr, ['--fb', modeName], { env: this.baseEnv, stdio: 'ignore', timeout: 3000 });
          }
          if (createdNew && !this.customModes.includes(modeName)) {
            this.customModes.push(modeName);
            while (this.customModes.length > MAX_CUSTOM_XRANDR_MODES) {
              const old = this.customModes[0] === modeName ? this.customModes.splice(1, 1)[0] : this.customModes.shift();
              if (!old) break;
              try { execFileSync(xrandr, ['--delmode', outputName, old], { env: this.baseEnv, stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
              try { execFileSync(xrandr, ['--rmmode', old], { env: this.baseEnv, stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
            }
          }
          this.info.width = target.width;
          this.info.height = target.height;
          return target;
        } catch {
          return this.syncGeometry();
        }
      }
      return this.syncGeometry();
    }

    if (this.x11vncBin && this.info.vncPort > 0) {
      try {
        execFileSync(this.x11vncBin, [
          '-display', `:${this.info.display}`,
          '-remote', `clip:${target.width}x${target.height}+0+0`,
          '-quiet',
        ], { env: this.baseEnv, stdio: 'ignore', timeout: 4000 });
      } catch {
        // Best-effort clip resize
      }
    }
    this.info.width = target.width;
    this.info.height = target.height;
    return target;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.exitListeners.length = 0;

    const signalAll = (sig: NodeJS.Signals) => {
      for (const { proc } of [...this.procs].reverse()) {
        if (proc.exitCode !== null) continue;
        const pid = proc.pid;
        if (typeof pid === 'number' && pid > 0) {
          try { process.kill(-pid, sig); continue; } catch { /* fall back */ }
        }
        try { proc.kill(sig); } catch { /* ignore */ }
      }
    };

    signalAll('SIGTERM');
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && this.procs.some(entry => entry.proc.exitCode === null)) {
      await delay(50);
    }
    if (this.procs.some(entry => entry.proc.exitCode === null)) {
      signalAll('SIGKILL');
      await delay(150);
    }
    this.procs = [];

    if (this.lockPath) {
      try { unlinkSync(this.lockPath); } catch { /* ignore */ }
      this.lockPath = null;
    }
    if (this.runtimeDir) {
      try { rmSync(this.runtimeDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.runtimeDir = null;
    }
  }
}
