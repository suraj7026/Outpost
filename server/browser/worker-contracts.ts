import type { BrowserLaunchOptions, BrowserPageFrame, BrowserStartInfo } from './engine.js';

export type BrowserWorkerCommand =
  | { type: 'open'; options: Omit<BrowserLaunchOptions, 'signal'> }
  | { type: 'close' }
  | { type: 'status' }
  | { type: 'ownerControl'; enabled: boolean }
  | { type: 'observe'; options?: { includeImage?: boolean; quality?: number } }
  | { type: 'act' | 'interact'; args: Record<string, unknown> }
  | { type: 'screenshot'; options?: { format?: 'jpeg' | 'png'; quality?: number } }
  | { type: 'resize'; width: number; height: number }
  | { type: 'reload'; options?: { ignoreCache?: boolean } }
  | { type: 'exportCookies' }
  | { type: 'importCookies'; cookies: Record<string, unknown>[] }
  | { type: 'watch'; subscription: string; tabId: string }
  | { type: 'unwatch'; subscription: string };

export type BrowserWorkerRequest = { request: string; session: string; command: BrowserWorkerCommand };
export type BrowserWorkerResponse =
  | { type: 'result'; request: string; value: unknown }
  | { type: 'error'; request: string; code: string; message: string }
  | { type: 'closed'; session: string }
  | { type: 'frame'; subscription: string; frame: BrowserPageFrame };

export type BrowserWorkerOpenResult = BrowserStartInfo;
