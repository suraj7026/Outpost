import { resolve, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { Ledger } from './core/ledger.js';
import { formatErrorForLog } from './core/contracts.js';
import { Coordinator } from './gateway/coordinator.js';
import { browserProfileRootFromEnvironment } from './browser/engine.js';
import { searchEndpoint } from './research/public-web.js';
import { httpServer } from './gateway/http.js';
import { Notifications } from './notifier/apns.js';
import type { APNsConfig } from './notifier/apns.js';
import { InferenceConfiguration } from './models/inference.js';
import { startLocalWorker } from './pi-worker/local.js';
import { WorkerClient } from './pi-worker/client.js';
import { EnvironmentOptions } from './environment/contracts.js';
import { hostAdministrationFromEnvironment } from './operations/hosts.js';
const root = resolve(process.env.OUTPOST_DATA ?? '.outpost');
const db = new Ledger(join(root,'ledger.sqlite'));
const inference = process.env.OUTPOST_OLLAMA_MODEL ? InferenceConfiguration.parse({ baseUrl: process.env.OUTPOST_OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',model: process.env.OUTPOST_OLLAMA_MODEL }) : undefined;
const hosts = hostAdministrationFromEnvironment(process.env);
const allowLegacy = process.env.OUTPOST_ALLOW_LEGACY_PROTOCOL;
if (allowLegacy !== undefined && allowLegacy !== 'true' && allowLegacy !== 'false') {
  throw new Error('OUTPOST_ALLOW_LEGACY_PROTOCOL must be true or false');
}
function detectRuntimeRelease(): string | undefined {
  if (process.env.OUTPOST_RUNTIME_RELEASE) return process.env.OUTPOST_RUNTIME_RELEASE;
  for (const name of ['host-manifest.json', 'release.json']) {
    const file = join(process.cwd(), name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
    } catch { /* ignore */ }
  }
  return undefined;
}
const detectedRelease = detectRuntimeRelease();
const environment = EnvironmentOptions.parse({
  label: process.env.OUTPOST_ENVIRONMENT_LABEL,
  ...(detectedRelease !== undefined ? { runtimeRelease: detectedRelease } : {}),
  allowLegacyProtocol: allowLegacy !== 'false',
});
const workerToken = process.env.OUTPOST_PI_WORKER_TOKEN_FILE
  ? readFileSync(process.env.OUTPOST_PI_WORKER_TOKEN_FILE, 'utf8').trim()
  : undefined;
const drainToken = process.env.OUTPOST_DRAIN_TOKEN_FILE && existsSync(process.env.OUTPOST_DRAIN_TOKEN_FILE)
  ? readFileSync(process.env.OUTPOST_DRAIN_TOKEN_FILE, 'utf8').trim()
  : undefined;
const internalToken = drainToken || workerToken;
const externalWorker = process.env.OUTPOST_PI_WORKER_URL && workerToken
  ? new WorkerClient(process.env.OUTPOST_PI_WORKER_URL, workerToken)
  : undefined;
const workspaceRoot = process.env.OUTPOST_WORKSPACE_ROOT ? resolve(process.env.OUTPOST_WORKSPACE_ROOT) : join(root, 'workspaces');
const localWorker = externalWorker ? undefined : await startLocalWorker(root, workspaceRoot, !!process.env.OUTPOST_WORKSPACE_ROOT, inference);
const worker = externalWorker ?? localWorker?.worker;
const coordinator = new Coordinator(db,root,{
  environment,
  ...(process.env.OUTPOST_WORKSPACE_ROOT ? { workspaceRoot: resolve(process.env.OUTPOST_WORKSPACE_ROOT), sharedWorkspaces: true } : {}),
  ...(worker ? { worker } : {}),
  ...(process.env.OUTPOST_SEARXNG_URL ? { searchEndpoint: searchEndpoint(process.env.OUTPOST_SEARXNG_URL) } : {}),
  ...(inference ? { inference } : {}),...(hosts ? { hosts } : {}),
  ...(process.env.OUTPOST_BROWSER_ENABLED === 'true' ? { browser: {
    profileRoot: browserProfileRootFromEnvironment(root, process.env),
    ...(process.env.OUTPOST_CHROME_BINARY ? { chromeBinary: process.env.OUTPOST_CHROME_BINARY } : {}),
    vision: process.env.OUTPOST_BROWSER_VISION !== 'false',
  } } : {}),
  unrestrictedCommands: process.env.OUTPOST_FULL_CONTROL === 'true',
  executables: (process.env.OUTPOST_EXECUTABLES ?? '').split(':').filter(Boolean),
});
const server = httpServer(coordinator,(process.env.OUTPOST_PAIRING_TOKEN ?? '').trim(), { ...(internalToken ? { internalToken } : {}) });
const notifier = new Notifications(db);
const apns: APNsConfig | undefined = process.env.APNS_KEY_FILE && process.env.APNS_TEAM_ID && process.env.APNS_KEY_ID && process.env.APNS_TOPIC ? {
  privateKeyPEM: readFileSync(process.env.APNS_KEY_FILE,'utf8'),teamId: process.env.APNS_TEAM_ID,keyId: process.env.APNS_KEY_ID,topic: process.env.APNS_TOPIC,environment: process.env.APNS_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
} : undefined;
let draining = false;
let drainQueued = false;
let notifying = false;
let notifyQueued = false;
function triggerNotifications() {
  if (!apns || !coordinator.dispatchEnabled) return;
  if (notifying) { notifyQueued = true; return; }
  notifying = true;
  void Promise.resolve().then(async () => {
    const pending = db.list('inbox').filter(row => row.data.state === 'pending').slice(0, 20);
    for (const notice of pending) {
      try { await notifier.deliver(notice.id, apns); }
      catch (error) { console.error('Push notification delivery failed:', formatErrorForLog(error)); }
    }
  }).catch(error =>
    console.error('Notification worker needs inspection:', formatErrorForLog(error)),
  ).finally(() => {
    notifying = false;
    if (notifyQueued) {
      notifyQueued = false;
      queueMicrotask(() => triggerNotifications());
    }
  });
}
function triggerDrain(includeScheduler = false) {
  if (!coordinator.dispatchEnabled) return;
  if (draining) { drainQueued = true; return; }
  draining = true;
  void Promise.resolve().then(async () => {
    if (includeScheduler && !coordinator.maintenance.holding) {
      try { coordinator.scheduler.tick(); }
      catch (error) { console.error('Scheduler tick needs inspection:', formatErrorForLog(error)); }
    }
    await coordinator.drain();
  }).catch(error =>
    console.error('Background work needs inspection:', formatErrorForLog(error)),
  ).finally(() => {
    draining = false;
    if (drainQueued) {
      drainQueued = false;
      queueMicrotask(() => triggerDrain(false));
    }
  });
}
const stopQueueWake = db.onChange(changes => {
  if (changes.some(change => change.kind === 'queue_item' || change.kind === 'task')) {
    queueMicrotask(() => triggerDrain(false));
  }
  if (apns && changes.some(change => change.kind === 'inbox')) {
    queueMicrotask(() => triggerNotifications());
  }
});
const timer = setInterval(() => {
  void coordinator.maintenance.advance().catch(error =>
    console.error('Maintenance hold needs reconciliation:', formatErrorForLog(error)),
  );
  triggerDrain(true);
},500);
const notifyTimer = apns ? setInterval(() => triggerNotifications(), 2000) : undefined;
notifyTimer?.unref();
const compactionTimer = setInterval(() => {
  if (coordinator.maintenance.holding) return;
  try { db.compact(); }
  catch (error) { console.error('Ledger compaction needs inspection:', formatErrorForLog(error)); }
}, 60 * 60 * 1000);
compactionTimer.unref();
server.requestTimeout = 300_000; server.headersTimeout = 10_000;
server.listen(Number(process.env.PORT ?? 4318),'127.0.0.1',() => console.log(`Outpost coordinator: http://127.0.0.1:${process.env.PORT ?? 4318} (loopback only); inference=${inference?.model ?? 'legacy/unconfigured'}; host administration=${!!hosts}`));
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => {
  stopQueueWake();
  clearInterval(timer); if (notifyTimer) clearInterval(notifyTimer); clearInterval(compactionTimer); coordinator.live.close();
  const finish = () => { localWorker?.close(); server.close(() => { db.close(); process.exit(0); }); };
  void coordinator.close().finally(finish);
});
