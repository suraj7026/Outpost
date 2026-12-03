import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type Cookie, type Dialog, type Locator, type Page } from 'playwright-core';
import { Fault } from '../core/contracts.js';
import { assertSafeBrowserUrl } from './ssrf-proxy.js';
import { isGoogleSearchChallenge } from './challenge.js';

export type BrowserEngine = 'chromium-headless';

export interface BrowserElement {
  ref: string;
  tag: string;
  role: string;
  label: string;
  text: string;
  type: string;
  xNorm: number;
  yNorm: number;
  screenBox: { x: number; y: number; width: number; height: number };
}

export interface BrowserDialog {
  id: string;
  kind: string;
  message: string;
}

export interface BrowserPointer {
  x: number;
  y: number;
  action: 'click' | 'hover' | 'move' | 'type' | 'scroll' | 'drag';
  seq: number;
  at: number;
}

export interface BrowserTab {
  tab: number;
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  crashed: boolean;
  document: number;
  viewport: number;
  pageGeneration?: number;
  dialog?: BrowserDialog;
  pointer?: BrowserPointer;
}

export interface BrowserStatusPayload {
  alive: boolean;
  url: string;
  title: string;
  tabs: BrowserTab[];
  width: number;
  height: number;
  crashed?: boolean;
}

export interface BrowserObservationPayload extends Omit<BrowserStatusPayload, 'alive'> {
  text: string;
  elements: BrowserElement[];
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  imageBase64?: string;
  mimeType?: string;
}

export interface BrowserScreenshotPayload extends Omit<BrowserStatusPayload, 'alive'> {
  imageBase64: string;
  mimeType: string;
}

export interface BrowserStartInfo {
  width: number;
  height: number;
}

export type BrowserViewportPreset = 'vertical' | 'fullscreen';

export const BROWSER_VIEWPORT_PRESETS: Record<BrowserViewportPreset, BrowserStartInfo> = {
  vertical: { width: 768, height: 1024 },
  fullscreen: { width: 1280, height: 720 },
};

export interface BrowserLaunchOptions {
  profileDir: string;
  width?: number;
  height?: number;
  chromeBinary?: string;
  proxyServer?: string;
  signal?: AbortSignal;
}

export interface BrowserPageFrame {
  data: Buffer;
  width: number;
  height: number;
  tabId: string;
  document: number;
  viewport: number;
}

export interface BrowserDriver {
  readonly info: BrowserStartInfo;
  observe(options?: { includeImage?: boolean; quality?: number }): Promise<BrowserObservationPayload>;
  act(params: Record<string, unknown>): Promise<BrowserObservationPayload>;
  interact(params: Record<string, unknown>): Promise<void>;
  setOwnerControl(enabled: boolean): Promise<void>;
  screenshot(options?: { format?: 'jpeg' | 'png'; quality?: number }): Promise<BrowserScreenshotPayload>;
  status(): Promise<BrowserStatusPayload>;
  watch(tabId: string, listener: (frame: BrowserPageFrame) => void): Promise<() => void>;
  resize(width: number, height: number): Promise<BrowserStartInfo>;
  reload(options?: { ignoreCache?: boolean }): Promise<Omit<BrowserStatusPayload, 'alive'> & { reloaded: boolean }>;
  exportCookies(): Promise<Record<string, unknown>[]>;
  importCookies(cookies: Record<string, unknown>[]): Promise<void>;
  isAlive(): boolean;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

export function clampBrowserViewport(width: number, height: number): BrowserStartInfo {
  return {
    width: Math.max(480, Math.min(2560, Math.floor(Math.round(width) / 2) * 2)),
    height: Math.max(400, Math.min(1600, Math.floor(Math.round(height) / 2) * 2)),
  };
}

export function publicBrowserAddress(address: string): string {
  if (address === 'about:blank') return address;
  try {
    const url = new URL(address);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.username = '';
    url.password = '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/(?:token|password|passcode|secret|session|credential|(?:^|[_-])code(?:$|[_-])|otp)/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.href;
  } catch {
    return '';
  }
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

type PageState = {
  id: string;
  pageGeneration: number;
  document: number;
  viewport: number;
  loading: boolean;
  crashed: boolean;
  lastUrl: string;
  title: string;
  titleRequest?: Promise<void>;
  dialog?: BrowserDialog & { handle: Dialog };
  pointer?: BrowserPointer;
};

type Cast = {
  listeners: Set<(frame: BrowserPageFrame) => void>;
  ready: Promise<{ dispose(): Promise<void> }>;
};

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const ACTIONABLE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'listbox', ...EDITABLE_ROLES]);
const MAX_SNAPSHOT_NODES = 2000;
const MAX_PAGE_TEXT = 16_000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function tidy(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

async function editableValues(page: Page): Promise<string[]> {
  const values = await Promise.all(page.frames().map(frame => frame.locator(EDITABLE).evaluateAll(elements =>
    elements.flatMap(el => {
      const value = 'value' in el ? el.value : el.textContent;
      return typeof value === 'string' && value.trim() ? [value] : [];
    }),
  )));
  return [...new Set(values.flat())].sort((left, right) => right.length - left.length);
}

function removeValues(text: string, values: readonly string[]): string {
  for (const value of values) {
    if (value.length >= 3 && text.includes(value)) text = text.replaceAll(value, '[redacted]');
  }
  return text;
}

function formatTree(tree: unknown, values: string[], width: number, height: number) {
  const elements: BrowserElement[] = [];
  const text: string[] = [];
  const pending = Array.isArray(tree) ? [...tree].reverse() : [tree];
  let remaining = MAX_SNAPSHOT_NODES;
  while (pending.length && remaining-- > 0) {
    const node = pending.pop();
    if (typeof node === 'string') {
      text.push(removeValues(tidy(node, 600), values));
      continue;
    }
    const { role, ref, name, text: rawText, children } = record(node);
    const roleName = tidy(role, 50);
    const editable = EDITABLE_ROLES.has(roleName);
    const label = removeValues(tidy(name, 180), values);
    const content = editable ? '' : removeValues(tidy(rawText, 600), values);
    if (label) text.push(label);
    if (content && label !== content) text.push(content);
    if (!editable && Array.isArray(children)) {
      for (let index = Math.min(children.length, remaining) - 1; index >= 0; index--) pending.push(children[index]);
    }
    if (typeof ref !== 'string' || !ACTIONABLE_ROLES.has(roleName) || elements.length >= 150) continue;
    const box = record(record(node).box);
    const x = Number(box.x) || 0, y = Number(box.y) || 0;
    const w = Number(box.width) || 0, h = Number(box.height) || 0;
    elements.push({
      ref, role: roleName, tag: roleName, label, text: content.slice(0, 180), type: editable ? 'text' : '',
      xNorm: Math.max(0, Math.min(1000, Math.round((x + w / 2) / width * 1000))),
      yNorm: Math.max(0, Math.min(1000, Math.round((y + h / 2) / height * 1000))),
      screenBox: { x, y, width: w, height: h },
    });
  }
  return { elements, text: text.join('\n').slice(0, MAX_PAGE_TEXT) };
}

export class PlaywrightBrowserDriver implements BrowserDriver {
  private readonly pages = new Map<Page, PageState>();
  private readonly casts = new Map<Page, Cast>();
  private refs = new Map<string, { x: number; y: number }>();
  private observedPage: Page | undefined;
  private observedDocument = -1;
  private activePage: Page;
  private alive = true;
  private ownerControl = false;
  private pointerSeq = 0;
  private closePromise: Promise<void> | undefined;
  private closeListeners: (() => void)[] = [];

  private constructor(private context: BrowserContext, first: Page, readonly info: BrowserStartInfo) {
    this.activePage = first;
    for (const page of context.pages()) this.registerPage(page);
    context.on('page', page => this.registerPage(page));
    context.on('close', () => this.handleDisconnected());
  }

  static async launch(options: BrowserLaunchOptions): Promise<PlaywrightBrowserDriver> {
    options.signal?.throwIfAborted();
    const info = clampBrowserViewport(options.width ?? 1280, options.height ?? 720);
    const env = browserEnvironment();
    mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
    chmodSync(options.profileDir, 0o700);
    cleanStaleChromeLocks(options.profileDir);
    const bundled = fileURLToPath(new URL('../../browser-runtime/chrome-headless-shell-linux64/chrome-headless-shell', import.meta.url));
    const executablePath = options.chromeBinary ?? env.OUTPOST_CHROME_BINARY ?? (existsSync(bundled) ? bundled : undefined);
    const context = await chromium.launchPersistentContext(options.profileDir, {
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      chromiumSandbox: !needsNoSandbox(env),
      env,
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      viewport: info,
      acceptDownloads: true,
      ...(options.proxyServer ? { proxy: { server: options.proxyServer, bypass: '<-loopback>' } } : {}),
      timeout: 20_000,
    });
    try {
      options.signal?.throwIfAborted();
      const first = context.pages()[0] ?? await context.newPage();
      return new PlaywrightBrowserDriver(context, first, info);
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  private registerPage(page: Page, id = randomUUID()): PageState {
    const existing = this.pages.get(page);
    if (existing) return existing;
    const state: PageState = { id, pageGeneration: 0, document: 0, viewport: 0, loading: false, crashed: false, lastUrl: page.url(), title: '' };
    this.pages.set(page, state);
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      state.document++;
      state.lastUrl = frame.url();
    });
    page.on('request', request => {
      if (!request.isNavigationRequest()) return;
      try {
        if (request.frame() === page.mainFrame()) {
          state.loading = true;
          state.document++;
        }
      } catch { /* A worker request has no frame. */ }
    });
    page.on('domcontentloaded', () => { state.loading = false; });
    page.on('requestfailed', request => {
      if (!request.isNavigationRequest()) return;
      try { if (request.frame() === page.mainFrame()) state.loading = false; } catch { /* No frame. */ }
    });
    page.on('dialog', dialog => {
      if (!this.ownerControl) {
        void (dialog.type() === 'alert' ? dialog.accept() : dialog.dismiss()).catch(() => {});
        return;
      }
      state.dialog = { id: randomUUID(), kind: dialog.type(), message: tidy(dialog.message(), 500), handle: dialog };
    });
    page.on('crash', () => {
      delete state.dialog;
      state.crashed = true;
      state.loading = false;
      state.document++;
    });
    page.on('close', () => {
      const order = [...this.pages.keys()];
      const oldIndex = order.indexOf(page);
      this.pages.delete(page);
      if (this.activePage === page) {
        const surviving = [...this.pages.keys()];
        this.activePage = surviving[Math.max(0, Math.min(oldIndex, surviving.length - 1))] ?? page;
      }
    });
    return state;
  }

  private handleDisconnected(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const listener of this.closeListeners.splice(0)) listener();
  }

  private async ensurePage(): Promise<Page> {
    if (!this.alive) throw new Fault('browser_interrupted', 'Browser disconnected. Open it again.');
    if (!this.activePage.isClosed()) return this.activePage;
    this.activePage = this.context.pages()[0] ?? await this.newPage();
    return this.activePage;
  }

  private async newPage(): Promise<Page> {
    const page = await this.context.newPage();
    const size = page.viewportSize();
    if (size?.width !== this.info.width || size?.height !== this.info.height) await page.setViewportSize(this.info);
    return page;
  }

  private async pageById(id: unknown): Promise<Page> {
    if (typeof id !== 'string') return this.ensurePage();
    for (const [page, state] of this.pages) if (state.id === id && !page.isClosed()) return page;
    throw new Fault('browser_tab_not_found', 'That tab is no longer open.');
  }

  private async history(page: Page): Promise<{ canGoBack: boolean; canGoForward: boolean }> {
    const fallback = { canGoBack: false, canGoForward: false };
    try {
      const cdp = await this.context.newCDPSession(page);
      try {
        const history = await cdp.send('Page.getNavigationHistory');
        return { canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex < history.entries.length - 1 };
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch {
      return fallback;
    }
  }

  private async tabsList(): Promise<BrowserTab[]> {
    const entries = [...this.pages.entries()].filter(([page]) => !page.isClosed());
    return Promise.all(entries.map(async ([page, state], index) => {
      if (!state.dialog && !state.crashed) {
        state.titleRequest ??= page.title().then(title => { state.title = tidy(title, 200); })
          .catch(() => {}).finally(() => { delete state.titleRequest; });
        await Promise.race([state.titleRequest, delay(100)]);
      }
      const pending = state.dialog;
      return {
        tab: index, tabId: state.id, url: publicBrowserAddress(page.url() || state.lastUrl),
        title: state.crashed ? 'Tab crashed' : state.title,
        active: page === this.activePage, loading: state.loading, crashed: state.crashed,
        ...(state.crashed || pending ? { canGoBack: false, canGoForward: false } : await this.history(page)),
        document: state.document, viewport: state.viewport, pageGeneration: state.pageGeneration,
        ...(pending ? { dialog: { id: pending.id, kind: pending.kind, message: pending.message } } : {}),
        ...(state.pointer ? { pointer: state.pointer } : {}),
      };
    }));
  }

  private target(params: Record<string, unknown>, page: Page): Locator | undefined {
    if (typeof params.ref !== 'string') return undefined;
    if (this.observedPage !== page || this.pages.get(page)?.document !== this.observedDocument || !this.refs.has(params.ref)) {
      throw new Fault('stale_observation', 'The page changed. Inspect it again before acting.');
    }
    return page.getByRef(params.ref);
  }

  private async maskedScreenshot(page: Page, format: 'jpeg' | 'png', quality?: number): Promise<Buffer> {
    return page.screenshot({
      type: format,
      ...(format === 'jpeg' ? { quality: quality ?? 70 } : {}),
      mask: page.frames().map(frame => frame.locator(EDITABLE)),
      maskColor: '#20242a',
      timeout: 5_000,
    });
  }

  isAlive(): boolean { return this.alive; }

  onClose(listener: () => void): void {
    if (this.alive) this.closeListeners.push(listener);
    else listener();
  }

  async status(): Promise<BrowserStatusPayload> {
    const page = await this.ensurePage();
    const tabs = await this.tabsList();
    const active = tabs.find(tab => tab.active);
    return {
      alive: this.alive, url: active?.url ?? '', title: active?.title ?? '', tabs,
      ...(page.viewportSize() ?? this.info), crashed: this.pages.get(page)?.crashed ?? false,
    };
  }

  async observe(options?: { includeImage?: boolean; quality?: number }): Promise<BrowserObservationPayload> {
    if (this.ownerControl) throw new Fault('browser_control_held', 'The owner has control of the browser.');
    const page = await this.ensurePage();
    const state = this.pages.get(page)!;
    const doc = state.document;
    const status = await this.status();
    const { alive: _alive, ...observation } = status;
    const { width, height } = observation;
    this.refs.clear();
    this.observedPage = page;
    this.observedDocument = doc;
    if (isGoogleSearchChallenge(status.url)) return { ...observation, elements: [], text: '' };
    if (status.crashed) return { ...observation, elements: [], text: 'The active tab crashed. Reload it to continue.' };
    const values = await editableValues(page).catch(() => null);
    if (!values) throw new Fault('browser_observation_unavailable', 'Could not safely inspect this page. Try observing again.');
    const tree: unknown = await page.ariaSnapshotJSON({ mode: 'ai', boxes: true, depth: 30, timeout: 4_000 });
    const snapshot = formatTree(tree, values, width, height);
    const image = options?.includeImage === false ? undefined : await this.maskedScreenshot(page, 'jpeg', options?.quality).catch(() => undefined);
    if (state.document !== doc || page !== this.activePage) {
      throw new Fault('stale_observation', 'The page changed while it was being inspected. Observe again.');
    }
    this.refs = new Map(snapshot.elements.map(el => [el.ref, { x: el.xNorm, y: el.yNorm }]));
    return {
      ...observation, ...snapshot,
      title: removeValues(observation.title, values),
      url: removeValues(observation.url, values),
      tabs: observation.tabs.map(tab => ({ ...tab, title: removeValues(tab.title, values), url: removeValues(tab.url, values) })),
      ...(image ? { imageBase64: image.toString('base64'), mimeType: 'image/jpeg' } : {}),
    };
  }

  private async navigate(page: Page, action: () => Promise<unknown>): Promise<void> {
    const state = this.pages.get(page)!;
    state.loading = true;
    try {
      await action();
    } catch {
      throw new Fault('browser_navigation_failed', 'The page could not load. The browser is still open.');
    } finally {
      state.loading = false;
    }
  }

  private pushFrame(page: Page): void {
    const state = this.pages.get(page);
    const cast = this.casts.get(page);
    if (!state || !cast || cast.listeners.size === 0 || page.isClosed() || state.crashed) return;
    const viewport = page.viewportSize() ?? this.info;
    const revision = state.viewport, document = state.document, tabId = state.id;
    void page.screenshot({ type: 'jpeg', quality: 68, timeout: 3_000 }).then(data => {
      const actual = page.viewportSize();
      if (page.isClosed() || state.crashed || state.viewport !== revision || state.document !== document ||
          !actual || actual.width !== viewport.width || actual.height !== viewport.height) return;
      const frame = { data, width: viewport.width, height: viewport.height, tabId, document, viewport: revision };
      for (const receive of cast.listeners) receive(frame);
    }).catch(() => {});
  }

  async setOwnerControl(enabled: boolean): Promise<void> {
    this.ownerControl = enabled;
    if (enabled) {
      if (!this.activePage.isClosed()) this.pushFrame(this.activePage);
      return;
    }
    await Promise.all([...this.pages.values()].map(async state => {
      const dialog = state.dialog;
      delete state.dialog;
      if (dialog) await dialog.handle.dismiss().catch(() => {});
    }));
  }

  private recordPointer(page: Page, x: number, y: number, action: BrowserPointer['action']): void {
    if (this.ownerControl) return;
    const state = this.pages.get(page);
    if (!state) return;
    const clamp = (value: number) => Math.max(0, Math.min(1000, Math.round(value)));
    state.pointer = { x: clamp(x), y: clamp(y), action, seq: ++this.pointerSeq, at: Date.now() };
  }

  private async resolvePointer(
    params: Record<string, unknown>,
    page: Page,
    ref: Locator | undefined,
    width: number,
    height: number,
  ): Promise<{ x: number; y: number } | undefined> {
    if (ref && typeof params.ref === 'string') {
      const box = await ref.boundingBox({ timeout: 500 }).catch(() => null);
      if (box && width > 0 && height > 0) {
        return {
          x: Math.max(0, Math.min(1000, Math.round((box.x + box.width / 2) / width * 1000))),
          y: Math.max(0, Math.min(1000, Math.round((box.y + box.height / 2) / height * 1000))),
        };
      }
      return this.refs.get(params.ref);
    }
    if (typeof params.x === 'number' && typeof params.y === 'number' &&
        Number.isFinite(params.x) && Number.isFinite(params.y) &&
        params.x >= 0 && params.x <= 1000 && params.y >= 0 && params.y <= 1000) {
      return { x: Math.round(params.x), y: Math.round(params.y) };
    }
    return undefined;
  }

  async interact(params: Record<string, unknown>): Promise<void> {
    const page = await this.pageById(params.action === 'switch_tab' ? undefined : params.tabId);
    const ref = this.target(params, page);
    const { width, height } = page.viewportSize() ?? this.info;
    const point = (x: unknown, y: unknown) => ({
      x: Math.max(0, Math.min(width - 1, Math.floor(Number(x) * width / 1000))),
      y: Math.max(0, Math.min(height - 1, Math.floor(Number(y) * height / 1000))),
    });
    const action = params.action;
    const button = params.button === 'right' || params.button === 'middle' ? params.button : 'left';
    if (typeof params.document === 'number' && this.pages.get(page)?.document !== params.document ||
        typeof params.viewport === 'number' && this.pages.get(page)?.viewport !== params.viewport) {
      throw new Fault('stale_browser_frame', 'The page changed. Wait for a fresh frame.');
    }
    if (action === 'dialog') {
      const state = this.pages.get(page)!;
      const dialog = state.dialog;
      if (!this.ownerControl || !dialog || dialog.id !== params.dialogId) {
        throw new Fault('browser_dialog_expired', 'That browser dialog has closed.');
      }
      delete state.dialog;
      if (params.accept) await dialog.handle.accept(typeof params.text === 'string' ? params.text : undefined);
      else await dialog.handle.dismiss();
    } else if (action === 'click') {
      const coords = await this.resolvePointer(params, page, ref, width, height);
      if (coords) this.recordPointer(page, coords.x, coords.y, 'click');
      const options = { button, clickCount: params.double ? 2 : 1, timeout: 2_500 } as const;
      if (ref) await ref.click(options);
      else {
        const { x, y } = point(params.x, params.y);
        if (params.double && typeof params.document === 'number') {
          await page.mouse.move(x, y);
          await page.mouse.down({ button, clickCount: 2 });
          await page.mouse.up({ button, clickCount: 2 });
        } else await page.mouse.click(x, y, options);
      }
    } else if (action === 'hover' || action === 'move') {
      const coords = await this.resolvePointer(params, page, ref, width, height);
      if (coords) this.recordPointer(page, coords.x, coords.y, action);
      if (ref) await ref.hover({ timeout: 2_500 });
      else { const { x, y } = point(params.x, params.y); await page.mouse.move(x, y); }
    } else if (action === 'type' || action === 'fill') {
      const coords = await this.resolvePointer(params, page, ref, width, height);
      const existing = this.pages.get(page)?.pointer;
      if (coords) this.recordPointer(page, coords.x, coords.y, 'type');
      else if (existing) this.recordPointer(page, existing.x, existing.y, 'type');
      const text = String(params.text ?? '');
      if (ref && (action === 'fill' || params.clear)) {
        await ref.fill(text, { timeout: 2_500 });
      } else {
        if (ref) await ref.click({ timeout: 2_500 });
        else if (typeof params.x === 'number' && typeof params.y === 'number') {
          const at = point(params.x, params.y);
          await page.mouse.click(at.x, at.y);
        }
        if (params.clear) await page.keyboard.press('ControlOrMeta+a').then(() => page.keyboard.press('Backspace'));
        if (text) await page.keyboard.insertText(text);
      }
      if (params.submit) await page.keyboard.press('Enter');
    } else if (action === 'press') {
      await page.keyboard.press(mapPlaywrightKey(String(params.key ?? '')));
    } else if (action === 'scroll') {
      const coords = await this.resolvePointer(params, page, ref, width, height);
      const existing = this.pages.get(page)?.pointer;
      this.recordPointer(page, coords?.x ?? existing?.x ?? 500, coords?.y ?? existing?.y ?? 500, 'scroll');
      if (ref) await ref.hover({ timeout: 2_500 });
      else if (typeof params.x === 'number' && typeof params.y === 'number') {
        const at = point(params.x, params.y);
        await page.mouse.move(at.x, at.y);
      }
      const amount = (Number(params.amount) || 4) * 120;
      const direction = params.direction ?? (Number(params.y) < 0 ? 'up' : 'down');
      await page.mouse.wheel(
        typeof params.deltaX === 'number' ? params.deltaX : direction === 'left' ? -amount : direction === 'right' ? amount : 0,
        typeof params.deltaY === 'number' ? params.deltaY : direction === 'up' ? -amount : direction === 'down' ? amount : 0,
      );
    } else if (action === 'drag') {
      const start = point(params.fromX, params.fromY), end = point(params.toX, params.toY);
      this.recordPointer(page, Number(params.fromX) || 0, Number(params.fromY) || 0, 'drag');
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      try {
        await page.mouse.move(end.x, end.y, { steps: 6 });
        this.recordPointer(page, Number(params.toX) || 0, Number(params.toY) || 0, 'drag');
      } finally { await page.mouse.up(); }
    } else if (action === 'wait') {
      await delay(Math.max(0.5, Math.min(10, Number(params.seconds) || 2)) * 1000);
    } else if (action === 'navigate' || action === 'new_tab') {
      const url = typeof params.url === 'string' ? assertSafeBrowserUrl(params.url) : undefined;
      const target = action === 'new_tab' ? await this.newPage() : page;
      if (action === 'new_tab') this.activePage = target;
      if (url) await this.navigate(target, () => target.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 }));
      if (!this.pages.get(target)?.pointer) this.recordPointer(target, 520, 340, 'hover');
    } else if (action === 'switch_tab') {
      const next = typeof params.tabId === 'string'
        ? await this.pageById(params.tabId)
        : [...this.pages.keys()][Number(params.tab)];
      if (!next || next.isClosed()) throw new Fault('browser_tab_not_found', 'That tab is no longer open.');
      this.activePage = next;
      await next.bringToFront();
    } else if (action === 'close_tab') {
      await page.close();
      await this.ensurePage();
    } else if (action === 'back' || action === 'forward') {
      const options = { waitUntil: 'domcontentloaded', timeout: 15_000 } as const;
      await this.navigate(page, () => action === 'back' ? page.goBack(options) : page.goForward(options));
    } else if (action === 'reload' || action === 'stop') {
      if (action === 'reload') await this.reloadPage(page);
      else {
        const cdp = await this.context.newCDPSession(page);
        try { await cdp.send('Page.stopLoading'); }
        finally { await cdp.detach().catch(() => {}); }
      }
    } else {
      throw new Error('unsupported_browser_action');
    }
  }

  async act(params: Record<string, unknown>): Promise<BrowserObservationPayload> {
    const page = await this.ensurePage();
    if (isGoogleSearchChallenge(page.url())) throw new Fault('browser_captcha_required', 'Ask the owner to take control of the current tab.');
    await this.interact(params);
    return this.observe({ includeImage: params.includeImage !== false });
  }

  async screenshot(options?: { format?: 'jpeg' | 'png'; quality?: number }): Promise<BrowserScreenshotPayload> {
    if (this.ownerControl) throw new Fault('browser_control_held', 'The owner has control of the browser.');
    const page = await this.ensurePage();
    if (isGoogleSearchChallenge(page.url())) throw new Fault('browser_captcha_required', 'Ask the owner to take control of the current tab.');
    const format = options?.format ?? 'jpeg';
    const image = await this.maskedScreenshot(page, format, options?.quality);
    const { alive: _alive, ...status } = await this.status();
    return { ...status, imageBase64: image.toString('base64'), mimeType: 'image/' + format };
  }

  async watch(tabId: string, listener: (frame: BrowserPageFrame) => void): Promise<() => void> {
    const page = await this.pageById(tabId);
    const state = this.pages.get(page)!;
    let cast = this.casts.get(page);
    if (!cast) {
      const listeners = new Set([listener]);
      const emit = (data: Buffer, width: number, height: number) => {
        const actual = page.viewportSize();
        if (page.isClosed() || state.crashed || !actual || actual.width !== width || actual.height !== height) return;
        const frame = { data, width, height, tabId, document: state.document, viewport: state.viewport };
        for (const receive of listeners) receive(frame);
      };
      const ready = page.screencast.start({
        quality: 68,
        size: { width: 2560, height: 1600 },
        onFrame: frame => emit(frame.data, frame.viewportWidth, frame.viewportHeight),
      });
      cast = { listeners, ready };
      this.casts.set(page, cast);
    } else {
      cast.listeners.add(listener);
    }
    const viewport = page.viewportSize() ?? this.info;
    const document = state.document, revision = state.viewport;
    const callerCast = cast;
    void page.screenshot({ type: 'jpeg', quality: 68, timeout: 3_000 }).then(data => {
      if (!page.isClosed() && !state.crashed && state.document === document && state.viewport === revision &&
          callerCast.listeners.has(listener)) {
        listener({ data, ...viewport, tabId, document, viewport: revision });
      }
    }).catch(() => {});
    const watched = cast;
    try {
      await watched.ready;
    } catch (error) {
      if (this.casts.get(page) === watched) this.casts.delete(page);
      throw error;
    }
    return () => {
      watched.listeners.delete(listener);
      if (watched.listeners.size !== 0 || this.casts.get(page) !== watched) return;
      this.casts.delete(page);
      void watched.ready.then(handle => handle.dispose()).catch(() => {});
    };
  }

  async resize(width: number, height: number): Promise<BrowserStartInfo> {
    const dims = clampBrowserViewport(width, height);
    await Promise.all([...this.pages].map(async ([page, state]) => {
      if (page.isClosed() || state.crashed) return;
      state.viewport++;
      await page.setViewportSize(dims);
      this.pushFrame(page);
    }));
    Object.assign(this.info, dims);
    return dims;
  }

  async reload(options?: { ignoreCache?: boolean }): Promise<Omit<BrowserStatusPayload, 'alive'> & { reloaded: boolean }> {
    await this.reloadPage(await this.ensurePage(), options);
    const { alive: _alive, ...status } = await this.status();
    return { ...status, reloaded: true };
  }

  private async reloadPage(page: Page, options?: { ignoreCache?: boolean }): Promise<void> {
    const state = this.pages.get(page)!;
    if (state.crashed) {
      const originalOrder = [...this.pages.keys()];
      const replacement = await this.newPage();
      const replacementState = this.pages.get(replacement)!;
      Object.assign(replacementState, { id: state.id, pageGeneration: state.pageGeneration + 1, document: state.document + 1, viewport: state.viewport });
      const wasActive = this.activePage === page;
      if (wasActive) this.activePage = replacement;
      await page.close().catch(() => {});
      const entries = new Map(this.pages);
      this.pages.clear();
      for (const key of originalOrder.map(key => key === page ? replacement : key)) {
        const value = entries.get(key);
        if (value) this.pages.set(key, value);
        entries.delete(key);
      }
      for (const [key, value] of entries) this.pages.set(key, value);
      if (/^https?:\/\//i.test(state.lastUrl)) {
        const url = assertSafeBrowserUrl(state.lastUrl);
        await this.navigate(replacement, () => replacement.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 }));
      }
    } else {
      await this.navigate(page, async () => {
        if (!options?.ignoreCache) return page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        const cdp = await this.context.newCDPSession(page);
        try { await cdp.send('Page.reload', { ignoreCache: true }); }
        finally { await cdp.detach().catch(() => {}); }
      });
    }
  }

  async exportCookies(): Promise<Record<string, unknown>[]> {
    return await this.context.cookies() as unknown as Record<string, unknown>[];
  }

  async importCookies(cookies: Record<string, unknown>[]): Promise<void> {
    if (cookies.length) await this.context.addCookies(cookies as unknown as Cookie[]);
  }

  async close(): Promise<void> {
    this.closePromise ??= this.context.close().catch(() => {}).finally(() => this.handleDisconnected());
    await this.closePromise;
  }
}

export async function launchTaskBrowser(options: BrowserLaunchOptions): Promise<BrowserDriver> {
  return PlaywrightBrowserDriver.launch(options);
}
