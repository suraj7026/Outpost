export interface BrowserPointer {
  x: number;
  y: number;
  action: 'click' | 'hover' | 'move' | 'type' | 'scroll' | 'drag';
  seq: number;
  at: number;
}

export interface BrowserTabState {
  tabId: string;
  title: string;
  url: string;
  active: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  crashed: boolean;
  document: number;
  viewport: number;
  dialog?: { id: string; kind: string; message: string };
  pointer?: BrowserPointer;
}

export interface BrowserLease {
  holder: string;
  leaseId: string;
  state: 'pending' | 'human' | 'releasing' | 'released' | 'expired';
  expiresAt: number;
}

export type BrowserViewportPreset = 'vertical' | 'fullscreen';

export function clampBrowserViewport(width: number, height: number): { width: number; height: number } {
  return {
    width: Math.max(480, Math.min(2560, Math.floor(Math.round(width) / 2) * 2)),
    height: Math.max(400, Math.min(1600, Math.floor(Math.round(height) / 2) * 2)),
  };
}

export interface BrowserViewState {
  session: { state?: string; action?: string; width?: number; height?: number; layout?: BrowserViewportPreset | null } | null;
  sessionId: string | null;
  tabs: BrowserTabState[];
  width?: number;
  height?: number;
  displayedTabId?: string | null;
  control?: BrowserLease | null;
  controlEpoch?: string;
  otherOpenBrowserCount?: number;
}

export interface BrowserViewFrame {
  sessionId: string;
  tabId: string;
  frameId: string;
  document: number;
  viewport: number;
  width: number;
  height: number;
  url: string;
}

export function decodeBrowserFrame(data: ArrayBuffer): BrowserViewFrame | null {
  if (data.byteLength < 8 || data.byteLength > 2 * 1024 * 1024 + 4_096) return null;
  const headerSize = new DataView(data).getUint32(0);
  if (headerSize < 2 || headerSize > 4096 || headerSize + 4 >= data.byteLength) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, headerSize)));
    if (typeof header?.frameId !== 'string' || typeof header.sessionId !== 'string' ||
      typeof header.tabId !== 'string' || !Number.isInteger(header.document) ||
      !Number.isInteger(header.viewport) || !Number.isInteger(header.width) ||
      !Number.isInteger(header.height) || header.width < 1 || header.height < 1 ||
      header.width > 2560 || header.height > 1600) return null;
    const bytes = data.slice(4 + headerSize);
    return { ...header, url: URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })) } as BrowserViewFrame;
  } catch {
    return null;
  }
}

export function browserAddress(input: string): string {
  const value = input.trim();
  if (!value || value === 'about:blank') return '';
  const web = /^https?:\/\//i.test(value);
  if (!web && /^[a-z][a-z\d+.-]*:/i.test(value) && !/^[^:\s]+:\d+(?:[/?#]|$)/.test(value)) {
    throw new Error('Enter an HTTP or HTTPS address.');
  }
  const host = /^(?:[^\s./]+\.)+[^\s./]+(?::\d+)?(?:[/?#]|$)/.test(value) && !/\s/.test(value);
  if (web || host) {
    try { return new URL(web ? value : 'https://' + value).href; }
    catch { throw new Error('Enter a valid web address.'); }
  }
  return 'https://www.google.com/search?' + new URLSearchParams({ q: value });
}
