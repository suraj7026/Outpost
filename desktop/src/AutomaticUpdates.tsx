import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { call, nativeApp, recordedPreview } from './api';
import { Badge, Button, Section, SettingRow } from './Interface';
import type { Metadata } from './Environments';
import type { Connection } from './useConnection';
import {
  automaticUpdateConnections,
  automaticUpdateTargets,
  automaticUpdatesAllowed,
  createServerUpdatesController,
  type AutomaticUpdatesInput,
  type AutomaticUpdatesSnapshot,
} from './automatic-updates';

type Controller = ReturnType<typeof createServerUpdatesController>;

export interface ServerUpdatesContextValue extends AutomaticUpdatesSnapshot {
  available: boolean;
  environments: Metadata['environments'];
  targetIds: string[];
  connectedIds: string[];
  check: Controller['check'];
  refreshAll: Controller['refreshAll'];
  apply: Controller['apply'];
  migrate: Controller['migrate'];
  rollback: Controller['rollback'];
  setAutoUpdate: Controller['setAutoUpdate'];
}

const AutomaticUpdatesContext = createContext<ServerUpdatesContextValue | null>(null);
export const useAutomaticUpdates = () => useContext(AutomaticUpdatesContext);

export function AutomaticUpdatesProvider({ registry, connections, children }: {
  registry: Metadata;
  connections: Record<string, Connection>;
  children: ReactNode;
}) {
  const input: AutomaticUpdatesInput = {
    native: nativeApp(),
    recordedPreview: recordedPreview(),
    environments: Object.values(registry.environments),
    connections,
  };
  const current = useRef(input);
  current.current = input;
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const [controller] = useState(() => createServerUpdatesController({
    input: () => current.current,
    invoke: (command, args) => call(command, args),
    onUpgraded: envId => { void connectionsRef.current[envId]?.connect(); },
  }));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const available = automaticUpdatesAllowed(input);
  const targetIds = automaticUpdateTargets(input);
  const connectedIds = automaticUpdateConnections(input);
  const scope = JSON.stringify([targetIds, connectedIds]);

  useEffect(() => {
    if (available) controller.start();
    return () => controller.stop();
  }, [controller, available]);

  useEffect(() => {
    controller.connectionsChanged();
  }, [controller, scope]);

  return (
    <AutomaticUpdatesContext.Provider value={{
      ...snapshot,
      available,
      environments: registry.environments,
      targetIds,
      connectedIds,
      check: controller.check,
      refreshAll: controller.refreshAll,
      apply: controller.apply,
      migrate: controller.migrate,
      rollback: controller.rollback,
      setAutoUpdate: controller.setAutoUpdate,
    }}>
      {children}
    </AutomaticUpdatesContext.Provider>
  );
}

export function AutomaticUpdatesSection() {
  const updates = useAutomaticUpdates();
  const targetIds = updates?.targetIds ?? [];
  const connectedIds = updates?.connectedIds ?? [];

  return (
    <Section
      title="Automatic server updates"
      description="Automatically push this app's signed server release when a selected server connects. No SSH password dialogs required once migrated."
    >
      {!updates?.available && (
        <p className="provider-runtime-note">Open the installed Outpost desktop app to manage server updates.</p>
      )}
      {updates?.available && targetIds.length === 0 && (
        <p className="provider-runtime-note">No saved servers are configured.</p>
      )}
      {targetIds.map(id => {
        const entry = updates?.servers[id];
        const connected = connectedIds.includes(id);
        const enabled = Boolean(updates?.autoUpdate[id]);
        const state = entry?.server?.state ?? 'idle';
        const statusText = !connected && !entry?.legacySigning
          ? 'Offline'
          : !entry?.server
            ? 'Checking…'
            : !entry.server.updaterReady
              ? (entry.legacySigning ? 'Update required · needs one-time v2 migration' : 'Needs one-time v2 migration')
              : state === 'running' || entry.restarting
                ? entry.server.stage || 'Updating…'
                : state === 'failed' || state === 'rolled_back'
                  ? entry.server.error || entry.server.stage
                  : entry.legacySigning
                    ? `Update required (${entry.bundled?.id ?? 'legacy signing'})`
                    : entry.updateAvailable
                      ? `Update available (${entry.bundled?.id ?? ''})`
                      : `Up to date (${entry.server.currentRelease ?? ''})`;

        return (
          <SettingRow
            key={id}
            title={updates?.environments[id]?.label ?? id}
            description={statusText}
          >
            <Badge tone={state === 'rolled_back' || state === 'failed' ? 'warning' : 'neutral'}>
              {enabled ? 'Auto' : 'Manual'}
            </Badge>
            <label className="provider-runtime-check">
              <input
                type="checkbox"
                aria-label={`Auto-update ${updates?.environments[id]?.label ?? id}`}
                checked={enabled}
                disabled={!updates?.available}
                onChange={e => updates?.setAutoUpdate(id, e.target.checked)}
              />
              Auto-update
            </label>
          </SettingRow>
        );
      })}
      {updates?.available && targetIds.length > 0 && (
        <div className="provider-runtime-footer">
          <Button onClick={() => updates.refreshAll()}>Check all connected servers</Button>
        </div>
      )}
    </Section>
  );
}

export function ServerUpdateIndicator({ environmentId, navigation = false }: {
  environmentId?: string | null;
  navigation?: boolean;
}) {
  const updates = useAutomaticUpdates();
  const entries = Object.values(updates?.servers ?? {}).filter(
    entry => environmentId === undefined || entry.environmentId === environmentId,
  );
  const attention = entries.some(entry =>
    entry.updateAvailable
    || entry.legacySigning
    || entry.busy
    || entry.server?.state === 'running'
    || entry.server?.state === 'rolled_back'
    || entry.server?.state === 'failed',
  );
  if (!attention) return null;
  return (
    <span className="server-update-indicator" title="Server update available or in progress" aria-label="Server update available or in progress">
      <span className="environment-status" />
      <ServerUpdateIcon size={navigation ? 14 : 17} aria-hidden="true" />
    </span>
  );
}

export function ServerUpdateIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 8V4h16v4M12 20V8m-5 5 5-5 5 5" />
    </svg>
  );
}
