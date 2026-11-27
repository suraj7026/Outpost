import type { BrowserDriver, BrowserLaunchOptions, BrowserObservationPayload } from './engine.js';

export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
);

export function createMockDriverFactory() {
  const launched: { options: BrowserLaunchOptions; driver: MockBrowserDriver }[] = [];
  let nextPort = 5910;
  const createDriver = async (options: BrowserLaunchOptions): Promise<BrowserDriver> => {
    options.signal?.throwIfAborted();
    const driver = new MockBrowserDriver(options, nextPort++);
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
  tabs: { tab: number; url: string; active: boolean }[];
  history: string[];
  cookies: Record<string, unknown>[] = [];
  alive = true;
  crashed = false;
  private listeners: (() => void)[] = [];
  actions: Record<string, unknown>[] = [];

  constructor(public options: BrowserLaunchOptions, vncPort: number) {
    this.info = {
      display: 99,
      cdpPort: 9222,
      vncPort,
      width: options.width ?? 1280,
      height: options.height ?? 720,
      backend: 'xvnc' as const,
      resizable: true,
    };
    this.url = options.startUrl ?? 'about:blank';
    this.history = [this.url];
    this.tabs = [{ tab: 0, url: this.url, active: true }];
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
          value: this.typed,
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

  async act(params: Record<string, unknown>): Promise<BrowserObservationPayload> {
    this.actions.push(params);
    switch (params.action) {
      case 'click':
        this.text = 'Clicked';
        break;
      case 'type':
      case 'fill':
        this.typed = params.clear ? String(params.text ?? '') : this.typed + String(params.text ?? '');
        break;
      case 'navigate':
        this.url = String(params.url);
        this.title = new URL(this.url).pathname || '/';
        this.history.push(this.url);
        this.tabs = this.tabs.map(t => (t.active ? { ...t, url: this.url } : t));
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
        this.url = String(params.url);
        this.title = new URL(this.url).pathname || '/';
        this.tabs = [
          ...this.tabs.map(t => ({ ...t, active: false })),
          { tab: this.tabs.length, url: this.url, active: true },
        ];
        break;
      case 'switch_tab': {
        const idx = Number(params.tab);
        if (idx < 0 || idx >= this.tabs.length) throw new Error('browser_tab_not_found');
        this.tabs = this.tabs.map((t, i) => ({ ...t, active: i === idx }));
        this.url = this.tabs[idx]!.url;
        this.title = new URL(this.url).pathname || '/';
        break;
      }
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

  async screenshot(): Promise<{ imageBase64: string; mimeType: string; width: number; height: number; url: string; title: string; tabs: { tab: number; url: string; active: boolean }[]; crashed?: boolean }> {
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
      tabs: this.tabs,
      width: this.info.width,
      height: this.info.height,
      crashed: this.crashed,
      backend: this.info.backend,
      resizable: this.info.resizable,
    };
  }

  async resize(width: number, height: number) {
    this.info.width = width;
    this.info.height = height;
    return { width, height, backend: this.info.backend, resizable: this.info.resizable };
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
