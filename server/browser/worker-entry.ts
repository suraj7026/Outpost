import { Fault } from '../core/contracts.js';
import { launchTaskBrowser, type BrowserDriver } from './engine.js';
import type { BrowserWorkerRequest, BrowserWorkerResponse } from './worker-contracts.js';

const drivers = new Map<string, BrowserDriver>();
const casts = new Map<string, { session: string; stop: () => void }>();
let shuttingDown = false;
let frameBackpressure = false;

function send(message: BrowserWorkerResponse, callback?: () => void): boolean {
  if (!process.connected || !process.send) return false;
  return process.send(message, () => callback?.());
}

function unwatch(subscription: string) {
  casts.get(subscription)?.stop();
  casts.delete(subscription);
}

async function dispatch({ session, command }: BrowserWorkerRequest): Promise<unknown> {
  if (shuttingDown) throw new Fault('browser_interrupted', 'The browser worker has stopped.');
  if (command.type === 'open') {
    const driver = await launchTaskBrowser(command.options);
    if (shuttingDown) {
      await driver.close();
      throw new Fault('browser_interrupted', 'The browser worker has stopped.');
    }
    drivers.set(session, driver);
    driver.onClose(() => {
      drivers.delete(session);
      for (const [subscription, cast] of casts) if (cast.session === session) unwatch(subscription);
      send({ type: 'closed', session });
    });
    return driver.info;
  }
  const driver = drivers.get(session);
  if (!driver) throw new Fault('browser_interrupted', 'The browser session disconnected.');
  switch (command.type) {
    case 'close': return driver.close();
    case 'status': return driver.status();
    case 'ownerControl': return driver.setOwnerControl(command.enabled);
    case 'observe': return driver.observe(command.options);
    case 'act': return driver.act(command.args);
    case 'interact': return driver.interact(command.args);
    case 'screenshot': return driver.screenshot(command.options);
    case 'resize': return driver.resize(command.width, command.height);
    case 'reload': return driver.reload(command.options);
    case 'exportCookies': return driver.exportCookies();
    case 'importCookies': return driver.importCookies(command.cookies);
    case 'unwatch': return unwatch(command.subscription);
    case 'watch': {
      let lastSent = 0;
      const stop = await driver.watch(command.tabId, frame => {
        const now = Date.now();
        if (frameBackpressure || frame.data.length > 2 * 1024 * 1024 || now - lastSent < 55) return;
        lastSent = now;
        frameBackpressure = !send({ type: 'frame', subscription: command.subscription, frame }, () => {
          frameBackpressure = false;
        });
      });
      if (drivers.get(session) === driver && !shuttingDown) casts.set(command.subscription, { session, stop });
      else stop();
      return;
    }
  }
}

process.on('message', (input: BrowserWorkerRequest) => {
  void dispatch(input).then(
    value => send({ type: 'result', request: input.request, value }),
    (error: unknown) => {
      // The client only gets a generic message; keep the real cause in the service journal.
      if (!(error instanceof Fault)) {
        console.error(`[outpost-browser] ${input.command.type} failed:`, error instanceof Error ? error.stack ?? error.message : error);
      }
      send({
        type: 'error', request: input.request,
        code: error instanceof Fault ? error.code : input.command.type === 'open' ? 'browser_launch_failed' : 'browser_operation_failed',
        message: error instanceof Fault ? error.message : input.command.type === 'open'
          ? 'Could not start sandboxed Chromium. Check the browser installation and service logs.'
          : 'The browser operation failed. Inspect the page before retrying.',
      });
    },
  );
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const subscription of casts.keys()) unwatch(subscription);
  const deadline = setTimeout(() => process.exit(1), 4_000);
  deadline.unref();
  await Promise.allSettled([...drivers.values()].map(driver => driver.close()));
  process.exit(0);
}
process.once('disconnect', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
