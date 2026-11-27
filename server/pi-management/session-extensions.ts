import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEventBus, DefaultResourceLoader, SettingsManager, type AgentSession, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { bundledExtensions } from './bundled-extensions.js';
import { managementError } from './contracts.js';
import { SessionBackground } from './session-background.js';
import type { ExtensionOverrides } from './runtime-config.js';
import { Mode } from '../core/contracts.js';

const manifest = z.object({ pi: z.object({ extensions: z.array(z.string()).min(1),
  skills: z.array(z.string()).optional(), prompts: z.array(z.string()).optional(), themes: z.array(z.string()).optional() }) });
const nativeAllowance = `Installed release extensions are available natively, including their tools and child agents. They may execute, read, and write with the worker's native privileges, without routing through outpost_action. This is an explicit exception to any instruction above that all actual work must use outpost_action. Existing coordinator-gated tools still use outpost_action and retain validation, execution boundaries, and evidence requirements, without per-action approval.`;

/**
 * In headless RPC mode (`ctx.hasUI === false`), pi-subagents' agent_end auto-drain throws when a
 * background child finishes failed/partial/needs-attention (designed for one-shot CLI exit codes).
 * Outpost retains the session via SessionBackground.drain() so the parent receives subagent-notify
 * and handles the failure normally instead of aborting the parent run.
 */
function isSubagentAutoDrainFailure(error: unknown, subagentEntries: ReadonlySet<string>): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { extensionPath?: unknown; event?: unknown; error?: unknown };
  return record.event === 'agent_end' &&
    typeof record.extensionPath === 'string' && subagentEntries.has(record.extensionPath) &&
    typeof record.error === 'string' &&
    /^Auto-drain failed for session '[^']+': Waited [^;]+; (?:done|attention required)\./.test(record.error);
}

/** Release packages only: no ambient settings packages, cwd extensions, or automatic installs. */
export async function sessionExtensions(options: { cwd: string; agentDir: string; systemPrompt: string; mode?: z.input<typeof Mode>; extensionOverrides?: z.infer<typeof ExtensionOverrides> | undefined; releaseDirectory?: string; modelRuntime?: ModelRuntime }) {
  const release = options.releaseDirectory ?? fileURLToPath(new URL('../../', import.meta.url));
  const auto = Mode.parse(options.mode ?? 'full_control') === 'auto';
  // Filter before importing packages: even extension factory/startup code can execute.
  const extensions = auto ? [] : bundledExtensions(release).extensions.filter(({ name }) => options.extensionOverrides?.[name] !== false);
  const entries: string[] = [];
  const subagentEntries = new Set<string>();
  const packages = extensions.map(({ name }) => {
    const directory = realpathSync(join(release, 'node_modules', name));
    const { pi } = manifest.parse(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')));
    for (const [kind, paths] of Object.entries(pi)) for (const path of paths ?? []) {
      const entry = realpathSync(join(directory, path));
      const suffix = relative(directory, entry);
      if (!suffix || suffix.startsWith('..') || isAbsolute(suffix)) throw managementError('session_extension_path_invalid');
      if (kind === 'extensions') {
        entries.push(entry);
        if (name === 'pi-subagents') subagentEntries.add(entry);
      }
    }
    return directory;
  });
  const events = createEventBus();
  const background = new SessionBackground(events, extensions.some(extension => extension.name === 'pi-subagents'));
  // noExtensions alone does not prevent the SDK package resolver installing settings packages.
  const loader = new DefaultResourceLoader({ cwd: options.cwd, agentDir: options.agentDir,
    settingsManager: SettingsManager.inMemory(), eventBus: events, additionalExtensionPaths: packages,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: !extensions.length ? options.systemPrompt : `${options.systemPrompt}\n\n${nativeAllowance}`, appendSystemPrompt: [] });
  await loader.reload();
  const loaded = loader.getExtensions();
  // Profiles already compose the package provider with credential/transport handling.
  // Loading its tools and hooks must not replace that native provider with the raw config.
  loaded.runtime.pendingProviderRegistrations = loaded.runtime.pendingProviderRegistrations.filter(
    registration => !options.modelRuntime?.getRegisteredNativeProvider(registration.name));
  if (loaded.errors.length || entries.some(entry => !loaded.extensions.some(extension => extension.resolvedPath === entry)))
    throw managementError('session_extensions_load_failed');
  if ([...loader.getSkills().diagnostics, ...loader.getPrompts().diagnostics, ...loader.getThemes().diagnostics].some(value => value.type === 'error'))
    throw managementError('session_extension_resources_invalid');
  let failed = false, shutdownFailed = false, shuttingDown = false, started = false;
  const check = () => { if (failed) throw managementError('session_extension_failed'); };
  const toolNames = () => [...new Set(loader.getExtensions().extensions.flatMap(extension => [...extension.tools.keys()]))];
  return {
    loader,
    background,
    observeSubagents(observer: (name: string, value: unknown) => void) {
      const names = ['subagent:async-started', 'subagent:async-complete', 'subagent:foreground-complete',
        'subagent:child-status', 'subagent:control-event', 'subagent:jobs-changed', 'subagent:process-terminal'];
      const releases = names.map(name => events.on(name, value => {
        // Observability must never reject a native lifecycle callback or change execution policy.
        try { observer(name, value); } catch { /* The observer owns its incomplete-evidence state. */ }
      }));
      return () => { for (const release of releases) release(); };
    },
    get toolNames() { return toolNames(); },
    check,
    async bind(session: AgentSession) {
      background.attach(session); started = true;
      await session.bindExtensions({ mode: 'rpc', abortHandler: () => { void session.abort(); },
        shutdownHandler: () => { void session.abort(); },
        onError: error => {
          if (!shuttingDown && isSubagentAutoDrainFailure(error, subagentEntries)) return;
          if (shuttingDown) shutdownFailed = true; else failed = true;
          void session.abort();
        } });
      await background.bind(session);
      check();
      // session_start can register tools dynamically (for example Ollama's web tools).
      session.setActiveToolsByName(auto ? ['outpost_action'] : [...new Set([...session.getActiveToolNames(), 'outpost_action', ...toolNames()])]);
      if (!['outpost_action', ...toolNames()].every(name => session.getActiveToolNames().includes(name)))
        throw managementError('session_extension_tools_missing');
    },
    async dispose(session: AgentSession, options?: { drainTimeoutMs?: number }) {
      let drained = true;
      try {
        const result = await background.drain(options?.drainTimeoutMs);
        drained = result.drained;
        shuttingDown = true;
        if (started) await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      } finally {
        background.release();
        events.clear();
        session.dispose();
      }
      if (shutdownFailed) throw managementError('session_extension_shutdown_failed');
      return { drained };
    },
  };
}
