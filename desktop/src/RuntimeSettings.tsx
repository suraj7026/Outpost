import { useEffect, useRef, useState } from 'react';
import { Cpu, Puzzle, RefreshCw, RotateCcw } from 'lucide-react';
import { nativeApp, recordedPreview } from './api';
import { Badge, Button, Section, SettingRow } from './Interface';
import type { Connection } from './useConnection';
import { ServerUpdateIcon, useAutomaticUpdates } from './AutomaticUpdates';
import './provider-runtime-parity.css';

type Manifest = { id: string; piVersion: string; sequence: number; extensions: { name: string; version: string }[] };
type RuntimeConfig = { revision: number; defaultTaskMode: 'auto' | 'full_control'; extensions: { enabled: Record<string, boolean> } };
type Inventory = { piVersion: string; releaseId: string; extensions: Manifest['extensions']; extensionStates?: Record<string, string>; manifest: Manifest | null; config?: RuntimeConfig };

const nativeExtensionsNotice = 'In Full control, installed native extensions and subagents run with the server worker’s permissions, without individual action approvals. Compatible Auto servers disable them for Auto tasks.';

export default function RuntimeSettings({ connection, startRequested = false }: { connection: Connection; startRequested?: boolean }) {
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState('');
  const [closingBrowsers, setClosingBrowsers] = useState(false);
  const inventoryVersion = useRef(0);
  const autoStartDone = useRef(false);
  const lastReleaseRef = useRef<string | null>(null);

  const updates = useAutomaticUpdates();
  const blocked = !nativeApp() || recordedPreview() || connection.retired || !!connection.info?.pendingError || !!connection.info?.pending;
  const environmentId = connection.environmentId;
  const entry = environmentId ? updates?.servers[environmentId] : undefined;
  const serverStatus = entry?.server ?? null;
  const bundled = entry?.bundled ?? null;
  const autoEnabled = environmentId ? Boolean(updates?.autoUpdate[environmentId]) : false;

  const isUpdating = Boolean(entry?.busy || entry?.migrating || entry?.restarting || serverStatus?.state === 'running');
  const updateOnly = Boolean((connection.updateRequired || entry?.legacySigning) && !connection.connected);
  const canUpdate = connection.connected || updateOnly;
  const updaterReady = Boolean(serverStatus?.updaterReady);
  const canMigrateInApp = Boolean(environmentId && serverStatus && !updaterReady && entry?.migration?.available);
  const updateAvailable = Boolean(entry?.updateAvailable || updateOnly);
  const canRollback = Boolean(
    connection.connected
    && updaterReady
    && serverStatus?.previousRelease
    && serverStatus.previousRelease !== serverStatus.currentRelease
    && !isUpdating,
  );

  // Fetch update status whenever opening this screen for a connected or update-required server.
  useEffect(() => {
    if (!environmentId || blocked || !canUpdate) return;
    void updates?.check(environmentId);
  }, [environmentId, blocked, canUpdate]);

  // Fetch Pi/extensions runtime inventory on connect and whenever installed release changes.
  const currentRelease = serverStatus?.currentRelease ?? null;
  useEffect(() => {
    let stopped = false;
    const version = ++inventoryVersion.current;
    if (!blocked && connection.connected) {
      void connection.api.agentRequest<Inventory>({ type: 'runtime.inventory' })
        .then(value => { if (!stopped && version === inventoryVersion.current) { setInventory(value); setRuntimeError(''); } })
        .catch(() => { if (!stopped && version === inventoryVersion.current) setRuntimeError('Runtime inventory unavailable.'); });
    }
    return () => { stopped = true; inventoryVersion.current += 1; };
  }, [environmentId, blocked, connection.connected, currentRelease]);

  // Refresh connection metadata after a completed release switch.
  useEffect(() => {
    if (!currentRelease) return;
    if (lastReleaseRef.current && lastReleaseRef.current !== currentRelease && connection.connected) {
      void connection.refresh();
    }
    lastReleaseRef.current = currentRelease;
  }, [currentRelease, connection.connected]);

  // Support #settings/servers/<id>/runtime/update deep-link.
  useEffect(() => {
    if (!startRequested || autoStartDone.current || !environmentId || blocked || !canUpdate || !entry?.server) return;
    autoStartDone.current = true;
    if (updaterReady && updateAvailable && !isUpdating) {
      void updates?.apply(environmentId);
    }
  }, [startRequested, environmentId, blocked, canUpdate, entry?.server, updaterReady, updateAvailable, isUpdating]);

  const changeRuntime = (request: Record<string, unknown>) => {
    const config = inventory?.config;
    if (!config || !connection.connected || isUpdating || runtimeBusy) return;
    setRuntimeBusy(true);
    setRuntimeError('');
    void (async () => {
      try {
        await connection.api.agentRequest({ ...request, expectedRevision: config.revision });
        const next = await connection.api.agentRequest<Inventory>({ type: 'runtime.inventory' });
        setInventory(next);
        await connection.refresh();
      } catch (err) {
        setRuntimeError(err instanceof Error ? err.message : 'Could not update runtime setting.');
      } finally {
        setRuntimeBusy(false);
      }
    })();
  };

  const observed = Boolean(inventory && connection.connected && !connection.retired);
  const config = inventory?.config;
  const engine = connection.runtime?.browserDirect ? connection.runtime.browserEngine : null;
  const liveRecordBrowsers = connection.records.filter(
    r => r.kind === 'browser' && ['starting', 'running', 'idle'].includes(String(r.data.state ?? '')),
  ).length;
  const hasBrowserRecords = connection.records.some(r => r.kind === 'browser');
  const openBrowserCount = hasBrowserRecords
    ? liveRecordBrowsers
    : (typeof connection.runtime?.openBrowsers === 'number' ? connection.runtime.openBrowsers : 0);
  const closeAllBrowsers = async () => {
    const epoch = connection.runtime?.browserControlEpoch;
    if (!epoch || !connection.connected || closingBrowsers || blocked) return;
    setClosingBrowsers(true);
    setRuntimeError('');
    try {
      await connection.api.browserRequest({ type: 'close_all', epoch });
      await connection.refresh();
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : 'Could not close open browsers.');
    } finally {
      setClosingBrowsers(false);
    }
  };
  const failedOrRolledBack = serverStatus?.state === 'rolled_back' || serverStatus?.state === 'failed';

  const summaryTitle = !environmentId
    ? 'Legacy connection'
    : isUpdating
      ? (entry?.migrating ? 'Migrating server to v2 updater…' : entry?.restarting ? 'Restarting server services…' : 'Updating server…')
      : !canUpdate
        ? 'Server offline'
        : !serverStatus
          ? 'Checking server version…'
          : !updaterReady
            ? 'One-time updater migration needed'
            : failedOrRolledBack
              ? (serverStatus.state === 'rolled_back' ? 'Update rolled back automatically' : 'Update failed')
              : updateOnly
                ? 'Server update required'
                : updateAvailable
                  ? 'Server update available'
                  : 'Your server is up to date';

  const summarySubtitle = !environmentId
    ? 'Save a v2 server connection to push updates from this app.'
    : isUpdating
      ? (serverStatus?.stage || (entry?.migrating ? 'Uploading release and migrating updater over SSH…' : 'Staging and restarting services (~5 seconds)…'))
      : !canUpdate
        ? 'Connect to this server to check or push updates.'
        : !serverStatus
          ? 'Comparing server release with this app.'
          : !updaterReady
            ? (updateOnly
              ? 'This server still uses legacy request signing. Normal access is paused until you migrate and update it to this app’s release.'
              : canMigrateInApp
                ? `Upgrade ${entry?.migration?.target ?? 'this server'} once to enable instant 1-click updates from Outpost.`
                : 'Migrate this server once to enable instant 1-click updates from Outpost.')
            : failedOrRolledBack
              ? (serverStatus.error || serverStatus.stage)
              : updateOnly
                ? `This server still uses legacy request signing. Normal access is paused until you push ${bundled?.id ?? 'the latest release'}.`
                : updateAvailable
                  ? `Push ${bundled?.id ?? 'new release'} directly from this app (${bundled?.size ? `${(bundled.size / 1024 / 1024).toFixed(1)} MiB` : 'prebuilt'}).`
                  : `Running ${serverStatus.currentRelease ?? inventory?.releaseId ?? 'latest release'}.`;

  return (
    <div className="runtime-settings provider-runtime-stack" aria-label="Server updates">
      <Section title="Server update">
        <div className="server-update-summary">
          <ServerUpdateIcon size={25} aria-hidden="true" />
          <div>
            <h2>{summaryTitle}</h2>
            <p>{summarySubtitle}</p>
          </div>
          {environmentId && updaterReady && (
            <Button
              variant={updateAvailable ? 'primary' : undefined}
              disabled={blocked || !canUpdate || isUpdating}
              onClick={() => void updates?.apply(environmentId)}
            >
              {isUpdating ? 'Updating…' : updateAvailable ? 'Update server' : 'Reinstall release'}
            </Button>
          )}
          {canMigrateInApp && environmentId && (
            <Button
              variant="primary"
              disabled={blocked || !canUpdate || isUpdating}
              onClick={() => void updates?.migrate(environmentId)}
            >
              {entry?.migrating ? 'Migrating…' : 'Migrate & update server'}
            </Button>
          )}
          {environmentId && (
            <Button
              disabled={blocked || !canUpdate || isUpdating}
              onClick={() => void updates?.check(environmentId)}
              aria-label="Check for server updates"
            >
              <RefreshCw size={15} aria-hidden="true" />
              <span>Check</span>
            </Button>
          )}
        </div>

        {isUpdating && <progress aria-label="Server update in progress" />}

        {environmentId && serverStatus && !updaterReady && (
          <div className="provider-runtime-callout" role="status">
            <div>
              <strong>Migrate this server to the v2 updater once</strong>
              {canMigrateInApp ? (
                <small>
                  Click <strong>Migrate &amp; update server</strong> to upgrade <code>{entry?.migration?.target}</code> and install this app&apos;s release in one step
                  {entry?.migration?.needsPassword ? ' (prompts once for sudo password if required)' : ''}.
                  All tasks, chats, credentials, and Chrome profiles are preserved. Future updates won&apos;t need SSH or sudo.
                </small>
              ) : (
                <small>
                  No saved SSH connection is linked to this server. Run <code>npm run migrate:updater -- &lt;user&gt;@&lt;host&gt;</code> from your Mac terminal, or connect the server through Server setup.
                  All tasks, chats, credentials, and Chrome profiles are preserved.
                </small>
              )}
            </div>
          </div>
        )}

        {failedOrRolledBack && serverStatus && (
          <div className="provider-runtime-callout" role="alert">
            <div>
              <strong>{serverStatus.state === 'rolled_back' ? 'Previous release restored' : 'Update error'}</strong>
              <small>{serverStatus.error ?? serverStatus.stage}</small>
              {serverStatus.logTail && (
                <details className="ui-details" style={{ marginTop: 8 }}>
                  <summary>Server logs (journalctl)</summary>
                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 260, overflow: 'auto', margin: '8px 0 0' }}>
                    {serverStatus.logTail}
                  </pre>
                </details>
              )}
            </div>
          </div>
        )}

        {entry?.error && <p role="alert" className="provider-runtime-note">{entry.error}</p>}

        <SettingRow
          title="Installed release"
          description={<code>{serverStatus?.currentRelease ?? inventory?.releaseId ?? connection.agentCatalogue?.releaseId ?? 'Unknown'}</code>}
          icon={<Cpu size={18} />}
        >
          <Badge tone={isUpdating || updateOnly ? 'warning' : observed ? 'success' : 'neutral'}>
            {isUpdating ? 'Updating' : connection.retired ? 'Unavailable' : updateOnly ? 'Update required' : !connection.connected ? 'Offline' : 'Connected'}
          </Badge>
        </SettingRow>

        {bundled && (
          <SettingRow
            title="Bundled in this app"
            description={<><code>{bundled.id}</code>{bundled.commit ? ` (${bundled.commit})` : ''} · Pi {bundled.piVersion ?? 'unknown'}</>}
          >
            <Badge tone={updateAvailable ? 'warning' : 'success'}>
              {updateAvailable ? 'Newer build' : 'Matches server'}
            </Badge>
          </SettingRow>
        )}

        {environmentId && (
          <SettingRow
            title="Auto-update when connected"
            description="Automatically push this app's signed prebuilt release whenever this server connects."
          >
            <input
              type="checkbox"
              aria-label="Auto-update when connected"
              checked={autoEnabled}
              disabled={blocked || !updates?.available}
              onChange={e => updates?.setAutoUpdate(environmentId, e.target.checked)}
            />
          </SettingRow>
        )}

        {environmentId && canRollback && serverStatus?.previousRelease && (
          <SettingRow
            title="Rollback to previous release"
            description={<>Switch back to <code>{serverStatus.previousRelease}</code> and restart services.</>}
          >
            <Button
              disabled={blocked || !connection.connected || isUpdating}
              onClick={() => void updates?.rollback(environmentId)}
            >
              <RotateCcw size={15} aria-hidden="true" />
              <span>Roll back</span>
            </Button>
          </SettingRow>
        )}
      </Section>

      <Section title="Pi runtime" description="Pi runs tasks on this server, not on your Mac.">
        <SettingRow
          title={`Pi ${inventory?.piVersion ?? connection.agentCatalogue?.piVersion ?? 'version unavailable'}`}
          description="Included in the prebuilt Outpost server release."
          icon={<Cpu size={18} />}
        />
      </Section>

      <Section title="Extensions & browser tools" description="Changes apply to new runs on this server.">
        {runtimeError && <p role="alert" className="provider-runtime-note">{runtimeError}</p>}
        {config && (
          <SettingRow title="Default task mode" description="Used for new tasks unless a mode is selected explicitly.">
            <select
              aria-label="Default task mode"
              value={config.defaultTaskMode}
              disabled={blocked || runtimeBusy || !connection.connected || isUpdating}
              onChange={e => changeRuntime({ type: 'runtime.set_default_task_mode', mode: e.target.value })}
            >
              <option value="auto">Auto</option>
              <option value="full_control">Full control</option>
            </select>
          </SettingRow>
        )}
        {inventory && Array.isArray(inventory.extensions) ? inventory.extensions.length ? inventory.extensions.map(extension => {
          const state = inventory.extensionStates?.[extension.name];
          if (config && (extension.name === 'pi-ollama-cloud' || extension.name === 'pi-subagents') && (state === 'enabled' || state === 'disabled')) {
            return (
              <SettingRow key={extension.name} title={extension.name} description={extension.version} icon={<Puzzle size={18} />}>
                <input
                  type="checkbox"
                  aria-label={`Enable ${extension.name}`}
                  checked={config.extensions.enabled[extension.name] ?? state === 'enabled'}
                  disabled={blocked || runtimeBusy || !connection.connected || isUpdating}
                  onChange={e => changeRuntime({ type: 'runtime.set_extension_enabled', name: extension.name, enabled: e.target.checked })}
                />
              </SettingRow>
            );
          }
          return (
            <SettingRow key={extension.name} title={extension.name} description={extension.version} icon={<Puzzle size={18} />}>
              <Badge tone={observed && state === 'enabled' ? 'success' : 'neutral'}>
                {observed && state === 'enabled' ? 'Enabled' : `${observed ? 'Installed' : 'Last reported'} · ${state || 'status unknown'}`}
              </Badge>
            </SettingRow>
          );
        }) : <p className="provider-runtime-note">No bundled extensions reported.</p>
          : <p className="provider-runtime-note">Extension inventory unavailable.</p>}
        {observed && Array.isArray(inventory?.extensions) && inventory.extensions.some(ext => inventory.extensionStates?.[ext.name] === 'enabled') && (
          <p className="provider-runtime-note">{nativeExtensionsNotice}</p>
        )}
        {engine && (
          <SettingRow title="Google Chrome" description="Idle sessions close after 5 minutes. Website sessions can persist. Chrome profile sign-in and sync are disabled." icon={<Puzzle size={18} />}>
            <Badge tone={openBrowserCount > 0 ? 'warning' : 'neutral'}>
              {!connection.connected ? 'Last reported' : openBrowserCount > 0 ? `${openBrowserCount} open` : 'Idle'}
            </Badge>
            {connection.connected && openBrowserCount > 0 && connection.runtime?.browserControlEpoch && (
              <Button disabled={blocked || closingBrowsers || isUpdating} onClick={() => void closeAllBrowsers()}>
                {closingBrowsers ? 'Closing…' : 'Close all browsers'}
              </Button>
            )}
          </SettingRow>
        )}
      </Section>
    </div>
  );
}
