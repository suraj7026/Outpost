import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type Cookie, type Page } from 'playwright-core';
import { clampViewport, VirtualDisplay, whichBinary } from './display.js';
import { assertSafeBrowserUrl } from './ssrf-proxy.js';

export type BrowserEngine = 'chrome-x11';

export interface BrowserElement {
  ref: string;
  tag: string;
  role: string;
  label: string;
  text: string;
  type: string;
  value?: string;
  xNorm: number;
  yNorm: number;
  screenBox: { x: number; y: number; width: number; height: number };
}

export interface BrowserTab {
  tab: number;
  url: string;
  active: boolean;
}

export interface BrowserObservationPayload {
  title: string;
  url: string;
  text: string;
  elements: BrowserElement[];
  tabs: BrowserTab[];
  width: number;
  height: number;
  crashed?: boolean;
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  imageBase64?: string;
  mimeType?: string;
}

export interface BrowserScreenshotPayload {
  imageBase64: string;
  mimeType: string;
  width: number;
  height: number;
  url: string;
  title: string;
  tabs: BrowserTab[];
  crashed?: boolean;
}

export interface BrowserStatusPayload {
  alive: boolean;
  url: string;
  title: string;
  tabs: BrowserTab[];
  width: number;
  height: number;
  crashed?: boolean;
  backend?: 'xvnc' | 'xvfb';
  resizable?: boolean;
}

export interface BrowserResizePayload {
  width: number;
  height: number;
  backend?: 'xvnc' | 'xvfb';
  resizable?: boolean;
}

export interface BrowserReloadPayload {
  reloaded: boolean;
  url: string;
  title: string;
  tabs: BrowserTab[];
  crashed?: boolean;
  width: number;
  height: number;
}

export interface BrowserStartInfo {
  display: number;
  cdpPort: number;
  vncPort: number;
  vncSocketPath?: string;
  vncPasswordFile?: string;
  width: number;
  height: number;
  backend?: 'xvnc' | 'xvfb';
  resizable?: boolean;
}

export interface BrowserLaunchOptions {
  profileDir: string;
  downloadsDir?: string;
  startUrl?: string;
  width?: number;
  height?: number;
  enableVnc?: boolean;
  headless?: boolean;
  chromeBinary?: string;
  proxyServer?: string;
  signal?: AbortSignal;
}

export interface BrowserDriver {
  readonly info: BrowserStartInfo;
  observe(options?: { includeImage?: boolean; annotate?: boolean; quality?: number }): Promise<BrowserObservationPayload>;
  act(params: Record<string, unknown>): Promise<BrowserObservationPayload>;
  screenshot(options?: { format?: 'jpeg' | 'png'; quality?: number; annotate?: boolean }): Promise<BrowserScreenshotPayload>;
  status?(): Promise<BrowserStatusPayload>;
  resize?(width: number, height: number): Promise<BrowserResizePayload>;
  reload?(options?: { ignoreCache?: boolean }): Promise<BrowserReloadPayload>;
  exportCookies(): Promise<Record<string, unknown>[]>;
  importCookies(cookies: Record<string, unknown>[]): Promise<void>;
  isAlive(): boolean;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

const ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'OUTPOST_CHROME_BINARY',
  'OUTPOST_CHROME_NO_SANDBOX',
  'OUTPOST_VNC_BACKEND',
  'OUTPOST_BROWSER_HEADLESS',
] as const;

const CHROME_CANDIDATES = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
] as const;

const PLAYWRIGHT_KEY_MAP: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  'shift+tab': 'Shift+Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  space: ' ',
  'controlormeta+a': 'ControlOrMeta+a',
  'ctrl+a': 'ControlOrMeta+a',
  'controlormeta+c': 'ControlOrMeta+c',
  'ctrl+c': 'ControlOrMeta+c',
  'controlormeta+v': 'ControlOrMeta+v',
  'ctrl+v': 'ControlOrMeta+v',
  'controlormeta+x': 'ControlOrMeta+x',
  'ctrl+x': 'ControlOrMeta+x',
  'controlormeta+z': 'ControlOrMeta+z',
  'ctrl+z': 'ControlOrMeta+z',
};

export function mapPlaywrightKey(key: string): string {
  const normalized = key
    .trim()
    .split('+')
    .map(part => part.trim().toLowerCase())
    .join('+');
  const mapped = PLAYWRIGHT_KEY_MAP[normalized];
  if (!mapped) throw new Error(`disallowed_browser_key:${key}`);
  return mapped;
}

export function browserEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    ALLOWED_ENV_KEYS.flatMap(key => (source[key] ? [[key, source[key]!]] : [])),
  );
}

export function browserProfileRootFromEnvironment(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.OUTPOST_CHROME_PROFILE_DIR || join(root, 'chrome-profiles');
}

export function findChromeBinary(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidates: string[] = [];
  if (override) candidates.push(override);
  if (env.OUTPOST_CHROME_BINARY) candidates.push(env.OUTPOST_CHROME_BINARY);
  candidates.push(...CHROME_CANDIDATES);
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    const resolved = whichBinary(name, env.PATH);
    if (resolved) return resolved;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    // Ignore when Playwright bundled browser is not installed
  }
  throw new Error('Google Chrome is not installed. Run a server update or install google-chrome-stable.');
}

const SKIP_PROFILE_CLONE_DIRS = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'Crashpad',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'DevToolsActivePort',
]);

/** Snapshot the primary owner profile into a concurrent ephemeral directory without copying caches or locks. */
export function cloneChromeProfile(primaryDir: string, destinationDir: string): void {
  mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  chmodSync(destinationDir, 0o700);
  if (!existsSync(primaryDir)) return;
  cpSync(primaryDir, destinationDir, {
    recursive: true,
    force: true,
    filter: src => {
      const name = src.split('/').pop() ?? '';
      return !SKIP_PROFILE_CLONE_DIRS.has(name);
    },
  });
  chmodSync(destinationDir, 0o700);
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

function cleanStaleChromeLocks(profileDir: string): void {
  const singleton = join(profileDir, 'SingletonLock');
  try {
    if (lstatSync(singleton).isSymbolicLink()) {
      const target = readlinkSync(singleton);
      const sepIdx = target.lastIndexOf('-');
      if (sepIdx > 0) {
        const lockHost = target.slice(0, sepIdx);
        const pidStr = target.slice(sepIdx + 1);
        if (/^\d+$/.test(pidStr)) {
          const ownerPid = Number(pidStr);
          if ((!lockHost || lockHost === hostname()) && pidAlive(ownerPid)) {
            throw new Error(`chrome_profile_in_use:pid=${ownerPid}`);
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('chrome_profile_in_use:')) throw error;
  }
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
    const p = join(profileDir, name);
    try {
      lstatSync(p);
      unlinkSync(p);
    } catch {
      // Lock file absent
    }
  }
}

function needsNoSandbox(env: Record<string, string>): boolean {
  const explicit = (env.OUTPOST_CHROME_NO_SANDBOX ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(explicit)) {
    console.warn('[outpost-browser] WARNING: OUTPOST_CHROME_NO_SANDBOX is explicitly enabled; launching Chrome without renderer sandbox.');
    return true;
  }
  return false;
}

interface RawPageSnapshot {
  title: string;
  url: string;
  text: string;
  elements: BrowserElement[];
  width: number;
  height: number;
  scroll: { x: number; y: number; maxX: number; maxY: number };
}

export class PlaywrightBrowserDriver implements BrowserDriver {
  readonly info: BrowserStartInfo;
  private context: BrowserContext;
  private display: VirtualDisplay | null;
  private activePage: Page;
  private crashedPages = new WeakSet<Page>();
  private lastElements = new Map<string, BrowserElement>();
  private alive = true;
  private closePromise: Promise<void> | null = null;
  private closeListeners: (() => void)[] = [];
  private headless: boolean;

  private constructor(
    context: BrowserContext,
    display: VirtualDisplay | null,
    activePage: Page,
    info: BrowserStartInfo,
    headless: boolean,
  ) {
    this.context = context;
    this.display = display;
    this.activePage = activePage;
    this.info = info;
    this.headless = headless;

    const attachPage = (page: Page) => {
      page.on('crash', () => {
        this.crashedPages.add(page);
      });
      page.on('close', () => {
        if (this.activePage === page) {
          const remaining = this.context.pages().filter(p => !p.isClosed());
          if (remaining.length > 0) this.activePage = remaining[remaining.length - 1]!;
        }
      });
    };

    for (const page of context.pages()) attachPage(page);
    context.on('page', page => {
      attachPage(page);
      this.activePage = page;
    });
    context.on('close', () => {
      this.handleDisconnected();
    });
    display?.onUnexpectedExit(() => {
      void this.close();
    });
  }

  static async launch(options: BrowserLaunchOptions): Promise<PlaywrightBrowserDriver> {
    options.signal?.throwIfAborted();
    const startUrl = options.startUrl === undefined ? 'about:blank' : assertSafeBrowserUrl(options.startUrl);
    const { width, height } = clampViewport(options.width ?? 1280, options.height ?? 720);
    const env = browserEnvironment();
    const headless = Boolean(
      options.headless ||
      ['1', 'true', 'yes'].includes((env.OUTPOST_BROWSER_HEADLESS ?? '').trim().toLowerCase()) ||
      process.platform !== 'linux',
    );
    const chromeBinary = findChromeBinary(options.chromeBinary);

    mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
    chmodSync(options.profileDir, 0o700);
    if (options.downloadsDir) {
      mkdirSync(options.downloadsDir, { recursive: true, mode: 0o700 });
    }
    cleanStaleChromeLocks(options.profileDir);

    let display: VirtualDisplay | null = null;
    if (!headless && process.platform === 'linux') {
      display = await VirtualDisplay.start({
        width,
        height,
        enableVnc: options.enableVnc ?? true,
        env,
      });
    }

    const launchEnv = display ? display.displayEnv : env;
    const maximized = Boolean(display && display.info.backend === 'xvnc');
    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-session-crashed-bubble',
      '--disable-features=TranslateUI',
      '--window-position=0,0',
      `--window-size=${width},${height}`,
      ...(maximized ? ['--start-maximized'] : []),
      ...(needsNoSandbox(env) ? ['--no-sandbox'] : []),
    ];

    let context: BrowserContext | null = null;
    const onAbort = () => {
      void context?.close().catch(() => {});
      void display?.stop().catch(() => {});
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      options.signal?.throwIfAborted();
      context = await chromium.launchPersistentContext(options.profileDir, {
        executablePath: chromeBinary,
        headless,
        env: launchEnv,
        viewport: headless ? { width, height } : null,
        acceptDownloads: true,
        ...(options.downloadsDir ? { downloadsPath: options.downloadsDir } : {}),
        ...(options.proxyServer ? { proxy: { server: options.proxyServer, bypass: '<-loopback>' } } : {}),
        args,
        timeout: 30_000,
      });
      options.signal?.throwIfAborted();

      const pages = context.pages();
      const activePage = pages[0] ?? (await context.newPage());
      if (activePage.url() !== startUrl) {
        await activePage.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      }
      options.signal?.throwIfAborted();

      const info: BrowserStartInfo = display
        ? {
            display: display.info.display,
            cdpPort: 0,
            vncPort: display.info.vncPort,
            ...(display.info.vncSocketPath ? { vncSocketPath: display.info.vncSocketPath } : {}),
            ...(display.info.vncPasswordFile ? { vncPasswordFile: display.info.vncPasswordFile } : {}),
            width: display.info.width,
            height: display.info.height,
            backend: display.info.backend,
            resizable: display.info.resizable,
          }
        : {
            display: 0,
            cdpPort: 0,
            vncPort: 0,
            width,
            height,
            backend: 'xvfb',
            resizable: true,
          };

      return new PlaywrightBrowserDriver(context, display, activePage, info, headless);
    } catch (error) {
      await context?.close().catch(() => {});
      await display?.stop().catch(() => {});
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  private handleDisconnected(): void {
    if (!this.alive) return;
    this.alive = false;
    const listeners = this.closeListeners.splice(0);
    for (const listener of listeners) {
      try { listener(); } catch { /* ignore */ }
    }
  }

  private ensurePage(): Page {
    if (!this.alive) throw new Error('Browser engine disconnected');
    if (this.activePage.isClosed()) {
      const open = this.context.pages().filter(p => !p.isClosed());
      if (open.length === 0) throw new Error('No open Chrome tabs');
      this.activePage = open[open.length - 1]!;
    }
    return this.activePage;
  }

  private tabsList(active: Page): BrowserTab[] {
    return this.context
      .pages()
      .filter(p => !p.isClosed())
      .map((page, index) => ({
        tab: index,
        url: page.url() || 'about:blank',
        active: page === active,
      }));
  }

  private resolveTarget(params: Record<string, unknown>, width: number, height: number): { x: number; y: number } {
    if (typeof params.ref === 'string' && params.ref.length > 0) {
      const element = this.lastElements.get(params.ref);
      if (!element) throw new Error('unknown_browser_ref');
      const box = element.screenBox;
      return {
        x: Math.max(0, Math.min(width - 1, Math.round(box.x + box.width / 2))),
        y: Math.max(0, Math.min(height - 1, Math.round(box.y + box.height / 2))),
      };
    }
    if (typeof params.x === 'number' && typeof params.y === 'number') {
      return {
        x: Math.max(0, Math.min(width - 1, Math.round((params.x / 1000) * width))),
        y: Math.max(0, Math.min(height - 1, Math.round((params.y / 1000) * height))),
      };
    }
    return { x: Math.round(width / 2), y: Math.round(height / 2) };
  }

  private async viewportSize(page: Page): Promise<{ width: number; height: number }> {
    const vp = page.viewportSize();
    if (vp && vp.width > 0 && vp.height > 0) return vp;
    try {
      const dims = await page.evaluate(() => ({
        width: window.innerWidth || document.documentElement.clientWidth || 1280,
        height: window.innerHeight || document.documentElement.clientHeight || 720,
      }));
      if (dims.width > 0 && dims.height > 0) return dims;
    } catch {
      // Fallback to tracked size
    }
    return { width: this.info.width, height: this.info.height };
  }

  isAlive(): boolean {
    return this.alive && (!this.display || this.display.isAlive());
  }

  onClose(listener: () => void): void {
    if (!this.alive) {
      try { listener(); } catch { /* ignore */ }
      return;
    }
    this.closeListeners.push(listener);
  }

  async observe(options?: { includeImage?: boolean; annotate?: boolean; quality?: number }): Promise<BrowserObservationPayload> {
    const page = this.ensurePage();
    if (this.display) {
      const dims = this.display.syncGeometry();
      this.info.width = dims.width;
      this.info.height = dims.height;
    }
    const tabs = this.tabsList(page);
    const crashed = this.crashedPages.has(page);
    if (crashed) {
      this.lastElements.clear();
      return {
        title: 'Tab crashed',
        url: page.url() || '',
        text: 'The active Chrome tab crashed. Reload the tab to continue.',
        elements: [],
        tabs,
        width: this.info.width,
        height: this.info.height,
        crashed: true,
      };
    }

    let snapshot: RawPageSnapshot;
    try {
      snapshot = await page.evaluate(({ maxEl, maxTxt }) => {
        const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
        const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 720);
        const scrollX = Math.max(0, Math.round(window.scrollX || document.documentElement.scrollLeft || 0));
        const scrollY = Math.max(0, Math.round(window.scrollY || document.documentElement.scrollTop || 0));
        const maxX = Math.max(0, Math.round((document.documentElement.scrollWidth || vw) - vw));
        const maxY = Math.max(0, Math.round((document.documentElement.scrollHeight || vh) - vh));
        const strings = {
          clean(raw: string | null | undefined) {
            return raw ? raw.replace(/[\uE000-\uF8FF]/g, ' ').replace(/\s+/g, ' ').trim() : '';
          },
        };
        const interactiveTags = new Set(['a', 'button', 'input', 'textarea', 'select', 'summary', 'option']);
        const interactiveRoles = new Set([
          'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
          'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
          'menuitemradio', 'slider', 'spinbutton',
        ]);
        const candidates: { priority: number; y: number; x: number; el: Omit<BrowserElement, 'ref'> }[] = [];
        const all = document.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          const node = all[i];
          if (!(node instanceof HTMLElement)) continue;
          const tag = node.tagName.toLowerCase();
          if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'svg') continue;
          if (node.getAttribute('aria-hidden') === 'true' || (node as HTMLInputElement).disabled) continue;
          if (tag === 'input' && (node as HTMLInputElement).type.toLowerCase() === 'hidden') continue;
          const rect = node.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) continue;
          const style = window.getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.pointerEvents === 'none') continue;
          if (Number.parseFloat(style.opacity || '1') <= 0.01) continue;
          const role = (node.getAttribute('role') || '').toLowerCase();
          const contentEditable = node.isContentEditable;
          const tabIndexAttr = node.getAttribute('tabindex');
          const hasTabIndex = tabIndexAttr !== null && /^-?\d+$/.test(tabIndexAttr) && Number(tabIndexAttr) >= 0;
          const ariaLabel = strings.clean(node.getAttribute('aria-label'));
          const placeholder = strings.clean(node.getAttribute('placeholder'));
          const titleAttr = strings.clean(node.getAttribute('title'));
          const visibleText = strings.clean(node.innerText || node.textContent).slice(0, 180);
          const hasClickableCursor =
            style.cursor === 'pointer' &&
            rect.width < vw * 0.92 &&
            rect.height < vh * 0.7 &&
            Boolean(visibleText || ariaLabel || titleAttr);
          const isInteractive =
            interactiveTags.has(tag) ||
            interactiveRoles.has(role) ||
            contentEditable ||
            (hasTabIndex && Boolean(visibleText || placeholder || ariaLabel)) ||
            hasClickableCursor;
          if (!isInteractive) continue;
          const vx1 = Math.max(0, Math.min(vw, rect.left));
          const vy1 = Math.max(0, Math.min(vh, rect.top));
          const vx2 = Math.max(0, Math.min(vw, rect.right));
          const vy2 = Math.max(0, Math.min(vh, rect.bottom));
          const bw = vx2 - vx1;
          const bh = vy2 - vy1;
          if (bw < 4 || bh < 4) continue;
          const cx = vx1 + bw / 2;
          const cy = vy1 + bh / 2;
          const xNorm = Math.max(0, Math.min(1000, Math.round((cx / vw) * 1000)));
          const yNorm = Math.max(0, Math.min(1000, Math.round((cy / vh) * 1000)));
          const inputType = tag === 'input' ? ((node as HTMLInputElement).type || 'text').toLowerCase() : '';
          let value = '';
          if (tag === 'input' || tag === 'textarea' || tag === 'select') {
            value = inputType === 'password' ? '' : strings.clean((node as HTMLInputElement).value).slice(0, 180);
          }
          const label = (
            tag === 'input' || tag === 'textarea' || tag === 'select'
              ? ariaLabel || placeholder || titleAttr || visibleText
              : visibleText || ariaLabel || placeholder || titleAttr
          ).slice(0, 180);
          const text = (visibleText || ariaLabel || placeholder).slice(0, 180);
          const priority = interactiveTags.has(tag) ? 0 : interactiveRoles.has(role) ? 1 : 2;
          candidates.push({
            priority,
            y: vy1,
            x: vx1,
            el: {
              tag,
              role,
              label,
              text,
              type: inputType,
              ...(value ? { value } : {}),
              xNorm,
              yNorm,
              screenBox: {
                x: Math.round(vx1 * 10) / 10,
                y: Math.round(vy1 * 10) / 10,
                width: Math.round(bw * 10) / 10,
                height: Math.round(bh * 10) / 10,
              },
            },
          });
        }
        candidates.sort((a, b) => a.priority - b.priority || a.y - b.y || a.x - b.x);
        const kept: { y: number; x: number; el: Omit<BrowserElement, 'ref'> }[] = [];
        const seen: { x: number; y: number; w: number; h: number; tag: string }[] = [];
        for (const item of candidates) {
          const b = item.el.screenBox;
          let dup = false;
          for (const prev of seen) {
            if (Math.abs(prev.x - b.x) <= 6 && Math.abs(prev.y - b.y) <= 6 && Math.abs(prev.w - b.width) <= 12 && Math.abs(prev.h - b.height) <= 12) {
              dup = true;
              break;
            }
            if (
              !interactiveTags.has(item.el.tag) &&
              interactiveTags.has(prev.tag) &&
              b.x <= prev.x + 2 &&
              b.y <= prev.y + 2 &&
              b.x + b.width >= prev.x + prev.w - 2 &&
              b.y + b.height >= prev.y + prev.h - 2 &&
              b.width <= prev.w * 1.4 &&
              b.height <= prev.h * 1.6
            ) {
              dup = true;
              break;
            }
          }
          if (dup) continue;
          seen.push({ x: b.x, y: b.y, w: b.width, h: b.height, tag: item.el.tag });
          kept.push({ y: item.y, x: item.x, el: item.el });
        }
        kept.sort((a, b) => Math.round(a.y / 12) - Math.round(b.y / 12) || a.x - b.x);
        const elements: BrowserElement[] = kept.slice(0, maxEl).map((item, idx) => ({
          ref: String(idx + 1),
          ...item.el,
        }));
        const rawText = (document.body?.innerText || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        return {
          title: document.title || '',
          url: window.location.href || '',
          text: rawText.slice(0, maxTxt),
          elements,
          width: vw,
          height: vh,
          scroll: { x: scrollX, y: scrollY, maxX, maxY },
        };
      }, { maxEl: 150, maxTxt: 16000 });
    } catch (error) {
      if (this.crashedPages.has(page)) {
        this.lastElements.clear();
        return {
          title: 'Tab crashed',
          url: page.url() || '',
          text: 'The active Chrome tab crashed. Reload the tab to continue.',
          elements: [],
          tabs,
          width: this.info.width,
          height: this.info.height,
          crashed: true,
        };
      }
      // Graceful fallback when a page is mid-navigation or showing an error interstitial.
      snapshot = {
        title: await page.title().catch(() => ''),
        url: page.url() || '',
        text: error instanceof Error ? `Page is loading or unavailable (${error.message.slice(0, 160)})` : '',
        elements: [],
        width: this.info.width,
        height: this.info.height,
        scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      };
    }

    this.lastElements = new Map(snapshot.elements.map(el => [el.ref, el]));
    const includeImage = options?.includeImage ?? true;
    let imageBase64: string | undefined;
    let mimeType: string | undefined;
    if (includeImage) {
      try {
        const quality = options?.quality ?? 75;
        const buf = await page.screenshot({ type: 'jpeg', quality, timeout: 10_000 });
        imageBase64 = buf.toString('base64');
        mimeType = 'image/jpeg';
      } catch {
        // Vision screenshot is best-effort if renderer is transitioning
      }
    }

    return {
      title: snapshot.title,
      url: snapshot.url || page.url() || '',
      text: snapshot.text,
      elements: snapshot.elements,
      tabs: this.tabsList(page),
      width: snapshot.width || this.info.width,
      height: snapshot.height || this.info.height,
      crashed: this.crashedPages.has(page),
      scroll: snapshot.scroll,
      ...(imageBase64 && mimeType ? { imageBase64, mimeType } : {}),
    };
  }

  async act(params: Record<string, unknown>): Promise<BrowserObservationPayload> {
    const page = this.ensurePage();
    const action = String(params.action ?? '');
    const { width, height } = await this.viewportSize(page);

    switch (action) {
      case 'click': {
        const { x, y } = this.resolveTarget(params, width, height);
        const button = (params.button === 'right' || params.button === 'middle' ? params.button : 'left') as 'left' | 'right' | 'middle';
        await page.mouse.click(x, y, { button, clickCount: params.double ? 2 : 1 });
        break;
      }
      case 'hover': {
        const { x, y } = this.resolveTarget(params, width, height);
        await page.mouse.move(x, y);
        break;
      }
      case 'type':
      case 'fill': {
        const hasTarget = typeof params.ref === 'string' || (typeof params.x === 'number' && typeof params.y === 'number');
        if (hasTarget) {
          const { x, y } = this.resolveTarget(params, width, height);
          await page.mouse.click(x, y);
          await delay(60);
        }
        const shouldClear = params.clear !== undefined ? Boolean(params.clear) : action === 'fill';
        if (shouldClear) {
          await page.keyboard.press('ControlOrMeta+a');
          await page.keyboard.press('Backspace');
        }
        const text = String(params.text ?? '');
        if (text) await page.keyboard.insertText(text);
        if (params.submit) {
          await delay(50);
          await page.keyboard.press('Enter');
        }
        break;
      }
      case 'press': {
        const mapped = mapPlaywrightKey(String(params.key ?? ''));
        await page.keyboard.press(mapped);
        break;
      }
      case 'scroll': {
        const direction = String(params.direction || (Number(params.y ?? 1) < 0 ? 'up' : 'down'));
        const amount = Math.max(1, Math.min(20, Math.trunc(Number(params.amount ?? 4) || 4)));
        const px = amount * 120;
        const target =
          typeof params.ref === 'string'
            ? this.resolveTarget(params, width, height)
            : typeof params.direction === 'string' && typeof params.x === 'number' && typeof params.y === 'number' && params.x >= 0 && params.x <= 1000 && params.y >= 0 && params.y <= 1000
              ? this.resolveTarget(params, width, height)
              : { x: Math.round(width / 2), y: Math.round(height * 0.5) };
        await page.mouse.move(target.x, target.y);
        const dx = direction === 'left' ? -px : direction === 'right' ? px : 0;
        const dy = direction === 'up' ? -px : direction === 'down' ? px : 0;
        await page.mouse.wheel(dx, dy);
        break;
      }
      case 'drag': {
        const fx = Math.max(0, Math.min(width - 1, Math.round((Number(params.fromX) / 1000) * width)));
        const fy = Math.max(0, Math.min(height - 1, Math.round((Number(params.fromY) / 1000) * height)));
        const tx = Math.max(0, Math.min(width - 1, Math.round((Number(params.toX) / 1000) * width)));
        const ty = Math.max(0, Math.min(height - 1, Math.round((Number(params.toY) / 1000) * height)));
        await page.mouse.move(fx, fy);
        await page.mouse.down();
        await page.mouse.move(tx, ty, { steps: 6 });
        await page.mouse.up();
        break;
      }
      case 'wait': {
        const seconds = Math.max(0.5, Math.min(10, Number(params.seconds ?? 2) || 2));
        await delay(Math.round(seconds * 1000));
        break;
      }
      case 'navigate': {
        const url = assertSafeBrowserUrl(String(params.url ?? ''));
        this.crashedPages.delete(page);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        break;
      }
      case 'new_tab': {
        const url = assertSafeBrowserUrl(String(params.url ?? ''));
        const nextPage = await this.context.newPage();
        this.activePage = nextPage;
        await nextPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        break;
      }
      case 'switch_tab': {
        const pages = this.context.pages().filter(p => !p.isClosed());
        const idx = Math.trunc(Number(params.tab));
        if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
          throw new Error('browser_tab_not_found');
        }
        this.activePage = pages[idx]!;
        await this.activePage.bringToFront();
        break;
      }
      case 'close_tab': {
        const pages = this.context.pages().filter(p => !p.isClosed());
        if (pages.length <= 1) throw new Error('browser_last_tab');
        const idx = pages.indexOf(page);
        await page.close();
        const remaining = this.context.pages().filter(p => !p.isClosed());
        this.activePage = remaining[Math.max(0, Math.min(idx, remaining.length - 1))]!;
        await this.activePage.bringToFront().catch(() => {});
        break;
      }
      case 'back': {
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        break;
      }
      default:
        throw new Error(`unsupported_browser_action:${action}`);
    }

    if (action !== 'wait') {
      await delay(180);
      const current = this.ensurePage();
      await current.waitForLoadState('domcontentloaded', { timeout: 4_000 }).catch(() => {});
      await delay(120);
    }

    return this.observe({
      includeImage: params.includeImage !== false,
      annotate: Boolean(params.annotate ?? false),
    });
  }

  async screenshot(options?: { format?: 'jpeg' | 'png'; quality?: number; annotate?: boolean }): Promise<BrowserScreenshotPayload> {
    const page = this.ensurePage();
    const format = options?.format === 'png' ? 'png' : 'jpeg';
    const buf = await page.screenshot({
      type: format,
      ...(format === 'jpeg' ? { quality: options?.quality ?? 70 } : {}),
      timeout: 10_000,
    });
    const title = await page.title().catch(() => '');
    const dims = await this.viewportSize(page);
    return {
      imageBase64: buf.toString('base64'),
      mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      width: dims.width || this.info.width,
      height: dims.height || this.info.height,
      url: page.url() || '',
      title,
      tabs: this.tabsList(page),
      crashed: this.crashedPages.has(page),
    };
  }

  async status(): Promise<BrowserStatusPayload> {
    const page = this.ensurePage();
    if (this.display) {
      const dims = this.display.syncGeometry();
      this.info.width = dims.width;
      this.info.height = dims.height;
    }
    const title = this.crashedPages.has(page) ? 'Tab crashed' : await page.title().catch(() => '');
    return {
      alive: this.isAlive(),
      url: page.url() || '',
      title,
      tabs: this.tabsList(page),
      width: this.info.width,
      height: this.info.height,
      crashed: this.crashedPages.has(page),
      backend: this.info.backend ?? 'xvfb',
      resizable: this.info.resizable ?? true,
    };
  }

  async resize(width: number, height: number): Promise<BrowserResizePayload> {
    const target = clampViewport(width, height);
    if (this.display) {
      const applied = this.display.resize(target.width, target.height);
      this.info.width = applied.width;
      this.info.height = applied.height;
      if (this.display.info.backend === 'xvfb') {
        try {
          const page = this.ensurePage();
          const cdp = await this.context.newCDPSession(page);
          try {
            const win = await cdp.send('Browser.getWindowForTarget') as { windowId?: number };
            if (typeof win.windowId === 'number') {
              await cdp.send('Browser.setWindowBounds', {
                windowId: win.windowId,
                bounds: { left: 0, top: 0, width: applied.width, height: applied.height, windowState: 'normal' },
              });
            }
          } finally {
            await cdp.detach().catch(() => {});
          }
        } catch {
          // Best-effort Chrome bounds sync on Xvfb
        }
      }
      return {
        width: this.info.width,
        height: this.info.height,
        backend: this.info.backend ?? 'xvfb',
        resizable: this.info.resizable ?? true,
      };
    }

    if (this.headless) {
      const page = this.ensurePage();
      await page.setViewportSize({ width: target.width, height: target.height });
    }
    this.info.width = target.width;
    this.info.height = target.height;
    return {
      width: this.info.width,
      height: this.info.height,
      backend: this.info.backend ?? 'xvfb',
      resizable: this.info.resizable ?? true,
    };
  }

  async reload(options?: { ignoreCache?: boolean }): Promise<BrowserReloadPayload> {
    let page = this.ensurePage();
    const url = page.url() || '';
    const wasCrashed = this.crashedPages.has(page);
    this.crashedPages.delete(page);

    if (wasCrashed && /^https?:\/\//i.test(url)) {
      const replacement = await this.context.newPage();
      this.activePage = replacement;
      await replacement.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      await page.close().catch(() => {});
      page = replacement;
    } else {
      try {
        if (options?.ignoreCache) {
          const cdp = await this.context.newCDPSession(page);
          try {
            await cdp.send('Page.reload', { ignoreCache: true });
          } finally {
            await cdp.detach().catch(() => {});
          }
          await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        } else {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        }
      } catch {
        if (/^https?:\/\//i.test(url)) {
          const replacement = await this.context.newPage();
          this.activePage = replacement;
          await replacement.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
          await page.close().catch(() => {});
          page = replacement;
        }
      }
    }

    const title = await page.title().catch(() => '');
    return {
      reloaded: true,
      url: page.url() || url,
      title,
      tabs: this.tabsList(page),
      crashed: this.crashedPages.has(page),
      width: this.info.width,
      height: this.info.height,
    };
  }

  async exportCookies(): Promise<Record<string, unknown>[]> {
    const cookies = await this.context.cookies();
    return cookies as unknown as Record<string, unknown>[];
  }

  async importCookies(cookies: Record<string, unknown>[]): Promise<void> {
    if (!cookies.length) return;
    await this.context.addCookies(cookies as unknown as Cookie[]);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      try {
        await this.context.close();
      } catch {
        // Ignore already-closed context
      }
      if (this.display) {
        await this.display.stop().catch(() => {});
      }
      this.handleDisconnected();
    })();
    return this.closePromise;
  }
}

export const ChromeX11Driver = PlaywrightBrowserDriver;

export async function launchTaskBrowser(options: BrowserLaunchOptions): Promise<BrowserDriver> {
  return PlaywrightBrowserDriver.launch(options);
}
