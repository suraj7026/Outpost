import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWorker } from './worker.js';

const profileDir = await mkdtemp(join(tmpdir(), 'outpost-browser-smoke-'));
const worker = new BrowserWorker();
try {
  const browser = await worker.create({ profileDir });
  const opening = await browser.observe({ includeImage: true });
  const tab = opening.tabs[0];
  if (opening.url !== 'about:blank' || !opening.imageBase64 || !tab) {
    throw new Error('Chromium could not capture a blank tab.');
  }
  let stop: (() => void) | undefined;
  let deadline: NodeJS.Timeout | undefined;
  try {
    const frame = await new Promise<{ width: number; height: number }>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('No browser frame was emitted.')), 5_000);
      void browser.watch(tab.tabId, resolve).then(dispose => { stop = dispose; }).catch(reject);
    });
    if (frame.width !== opening.width || frame.height !== opening.height) {
      throw new Error('Browser frame and viewport dimensions differ.');
    }
  } finally {
    clearTimeout(deadline);
    stop?.();
    await browser.close();
  }
  console.log('chromium-headless-ok');
} finally {
  await worker.close();
  await rm(profileDir, { recursive: true, force: true });
}
