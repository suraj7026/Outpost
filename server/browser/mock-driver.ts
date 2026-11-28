import { randomUUID } from 'node:crypto';
import type { BrowserDriver, BrowserLaunchOptions, BrowserObservationPayload, BrowserPageFrame, BrowserPointer, BrowserTab } from './engine.js';

export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
);

export function createMockDriverFactory() {
  const launched: { options: BrowserLaunchOptions; driver: MockBrowserDriver }[] = [];
  const createDriver = async (options: BrowserLaunchOptions): Promise<BrowserDriver> => {
    options.signal?.throwIfAborted();
    const driver = new MockBrowserDriver(options);
    launched.push({ options, driver });
    return driver;
  };
  return { createDriver, launched };
}

export class MockBrowserDriver implements BrowserDriver {
  readonly info;
  url: string;
  title = 'Browser fixture';
  text = 'Continue';
  typed = '';
  tabs: BrowserTab[];
  history: string[];
  cookies: Record<string, unknown>[] = [];
  alive = true;
  crashed = false;
  private listeners: (() => void)[] = [];
  private pointerSeq = 0;
  private ownerControl = false;
  actions: Record<string, unknown>[] = [];

  constructor(public options: BrowserLaunchOptions) {
    this.info = { width: options.width ?? 1280, height: options.height ?? 720 };
    this.url = 'about:blank';
    this.history = [this.url];
    this.tabs = [this.makeTab(0, this.url)];
  }

  private makeTab(tab: number, url: string): BrowserTab {
    return {
      tab, tabId: randomUUID(), url, title: this.title, active: true,
      loading: false, canGoBack: false, canGoForward: false, crashed: false, document: 0, viewport: 0,
    };
  }

  private snapshot(includeImage = true): BrowserObservationPayload {
    return {
      title: this.title,
      url: this.url,
      text: this.text,
      elements: [
        {
          ref: '1',
          tag: 'input',
          role: 'textbox',
          label: 'Name',
          text: '',
          type: 'text',
          xNorm: 200,
          yNorm: 200,
          screenBox: { x: 180, y: 120, width: 240, height: 32 },
        },
        {
          ref: '2',
          tag: 'button',
          role: 'button',
          label: 'Continue',
          text: this.text,
          type: 'button',
          xNorm: 400,
          yNorm: 200,
          screenBox: { x: 440, y: 120, width: 120, height: 36 },
        },
      ],
      tabs: this.tabs,
      width: this.info.width,
      height: this.info.height,
      crashed: this.crashed,
      ...(includeImage ? { imageBase64: PNG_1X1.toString('base64'), mimeType: 'image/jpeg' } : {}),
    };
  }

  async observe(options?: { includeImage?: boolean }): Promise<BrowserObservationPayload> {
    return this.snapshot(options?.includeImage ?? true);
  }

  private setPointer(x: number, y: number, action: BrowserPointer['action']) {
    if (this.ownerControl) return;
    const pointer: BrowserPointer = {
      x: Math.max(0, Math.min(1000, Math.round(x))),
      y: Math.max(0, Math.min(1000, Math.round(y))),
      action,
      seq: ++this.pointerSeq,
      at: Date.now(),
    };
    this.tabs = this.tabs.map(t => (t.active ? { ...t, pointer } : t));
  }

  async act(params: Record<string, unknown>): Promise<BrowserObservationPayload> {
    this.actions.push(params);
    const refPoint = params.ref === '1' ? { x: 200, y: 200 } : params.ref === '2' ? { x: 400, y: 200 } : undefined;
    const explicit = typeof params.x === 'number' && typeof params.y === 'number' && params.x >= 0 && params.x <= 1000 && params.y >= 0 && params.y <= 1000
      ? { x: params.x, y: params.y } : undefined;
    const coords = refPoint ?? explicit;
    switch (params.action) {
      case 'click':
        if (coords) this.setPointer(coords.x, coords.y, 'click');
        this.text = 'Clicked';
        break;
      case 'hover':
      case 'move':
        if (coords) this.setPointer(coords.x, coords.y, params.action);
        break;
      case 'scroll': {
        const prev = this.tabs.find(t => t.active)?.pointer;
        this.setPointer(coords?.x ?? prev?.x ?? 500, coords?.y ?? prev?.y ?? 500, 'scroll');
        break;
      }
      case 'drag':
        this.setPointer(Number(params.toX) || 0, Number(params.toY) || 0, 'drag');
        break;
      case 'type':
      case 'fill':
        if (coords) this.setPointer(coords.x, coords.y, 'type');
        this.typed = params.clear ? String(params.text ?? '') : this.typed + String(params.text ?? '');
        break;
      case 'navigate':
        this.url = new URL(String(params.url)).href;
        this.title = new URL(this.url).pathname === '/' ? 'Browser fixture' : new URL(this.url).pathname;
        this.history.push(this.url);
        this.tabs = this.tabs.map(t => t.active
          ? { ...t, url: this.url, title: this.title, canGoBack: true, document: t.document + 1 }
          : t);
        if (!this.tabs.find(t => t.active)?.pointer) this.setPointer(520, 340, 'hover');
        break;
      case 'back':
        if (this.history.length > 1) {
          this.history.pop();
          this.url = this.history[this.history.length - 1]!;
          this.title = new URL(this.url).pathname || '/';
          this.tabs = this.tabs.map(t => (t.active ? { ...t, url: this.url } : t));
        }
        break;
      case 'new_tab':
        this.url = String(params.url ?? 'about:blank');
        this.title = new URL(this.url).pathname || '/';
        this.tabs = [
          ...this.tabs.map(t => ({ ...t, active: false })),
          this.makeTab(this.tabs.length, this.url),
        ];
        break;
      case 'switch_tab': {
        const idx = typeof params.tabId === 'string' ? this.tabs.findIndex(t => t.tabId === params.tabId) : Number(params.tab);
        if (idx < 0 || idx >= this.tabs.length) throw new Error('browser_tab_not_found');
        this.tabs = this.tabs.map((t, i) => ({ ...t, active: i === idx }));
        this.url = this.tabs[idx]!.url;
        this.title = new URL(this.url).pathname || '/';
        break;
      }
      case 'reload': await this.reload(); break;
      case 'close_tab': {
        if (this.tabs.length <= 1) throw new Error('browser_last_tab');
        const activeIdx = this.tabs.findIndex(t => t.active);
        const remaining = this.tabs.filter((_, i) => i !== activeIdx).map((t, i) => ({ ...t, tab: i, active: i === 0 }));
        this.tabs = remaining;
        this.url = remaining[0]!.url;
        this.title = new URL(this.url).pathname || '/';
        break;
      }
    }
    return this.snapshot(Boolean(params.includeImage ?? true));
  }

  async setOwnerControl(enabled: boolean): Promise<void> { this.ownerControl = enabled; }

  async interact(params: Record<string, unknown>): Promise<void> {
    await this.act({ ...params, includeImage: false });
  }

  async watch(tabId: string, receive: (frame: BrowserPageFrame) => void): Promise<() => void> {
    const tab = this.tabs.find(item => item.tabId === tabId);
    if (!tab) throw new Error('browser_tab_not_found');
    receive({ data: PNG_1X1, ...this.info, tabId, document: tab.document, viewport: tab.viewport });
    return () => {};
  }

  async screenshot(): Promise<{ imageBase64: string; mimeType: string; width: number; height: number; url: string; title: string; tabs: BrowserTab[]; crashed?: boolean }> {
    return {
      imageBase64: PNG_1X1.toString('base64'),
      mimeType: 'image/png',
      width: this.info.width,
      height: this.info.height,
      url: this.url,
      title: this.title,
      tabs: this.tabs,
      crashed: this.crashed,
    };
  }

  async status() {
    return {
      alive: this.alive,
      url: this.url,
      title: this.title,
      tabs: this.tabs.map(tab => ({ ...tab, crashed: tab.active && this.crashed })),
      width: this.info.width,
      height: this.info.height,
      crashed: this.crashed,
    };
  }

  async resize(width: number, height: number) {
    this.info.width = width;
    this.info.height = height;
    this.tabs = this.tabs.map(tab => ({ ...tab, viewport: tab.viewport + 1 }));
    return { width, height };
  }

  async reload() {
    this.crashed = false;
    return {
      reloaded: true,
      url: this.url,
      title: this.title,
      tabs: this.tabs,
      crashed: false,
      width: this.info.width,
      height: this.info.height,
    };
  }

  async exportCookies(): Promise<Record<string, unknown>[]> { return [...this.cookies]; }
  async importCookies(cookies: Record<string, unknown>[]): Promise<void> { this.cookies = [...cookies]; }
  isAlive(): boolean { return this.alive; }
  onClose(listener: () => void): void { this.listeners.push(listener); }
  async close(): Promise<void> {
    if (!this.alive) return;
    this.alive = false;
    for (const listener of this.listeners) listener();
  }
}
