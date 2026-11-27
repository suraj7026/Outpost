import { AutomaticUpdatesSection } from './AutomaticUpdates';
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Plus, Server, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { Connection } from "./useConnection";
import { EnvironmentContext } from "./EnvironmentContext";
import { ownerKey, type Metadata, type MutateRegistry } from "./Environments";
import { AppearanceSettings, type Appearance } from "./appearance";
import EnvironmentSettings from "./EnvironmentSettings";
import ConnectionSettings from "./ConnectionSettings";
import ServerSetup from "./ServerSetup";
import RuntimeSettings from "./RuntimeSettings";
import ProviderImport from "./agent/ProviderImport";
import type { ChatGroup, OpenChat } from "./ChatHistory";
import { Badge, Button } from './Interface';
import { nativeApp, recordedPreview } from './api';
import "./settings-workspace.css";
import "./settings-refinement.css";
import "./settings-pages.css";

export const settingsLocation = () => window.location.hash.startsWith("#settings") ? window.location.hash.slice(1) : "settings";
const tabs = [{ id: "general", label: "General" }, { id: "setup", label: "Connection" }, { id: "models", label: "Models & providers" }, { id: "runtime", label: "Server update" }, { id: "devices", label: "Devices" }, { id: "recovery", label: "Recovery" }] as const;
export type ServerSettingsTab = typeof tabs[number]["id"];

export default function SettingsWorkspace({ registry, connections, groups, appearance, mutate, refresh, openChat }: {
  registry: Metadata; connections: Record<string, Connection>; groups: ChatGroup[]; appearance: Appearance; mutate: MutateRegistry; refresh: () => Promise<void>; openChat?: OpenChat;
}) {
  const [path, setPath] = useState(settingsLocation);
  const [providerRequest, setProviderRequest] = useState<{ id: string }>();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const update = () => setPath(settingsLocation());
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); heading.current?.closest(".page")?.scrollTo(0, 0); }, [path]);
  const parts = path.split("/"), section = parts[1], id = parts[2];
  const adding = section === "servers" && id === "new";
  const owner = groups.find(group => ownerKey(group.id) === id && !group.archived);
  const connection = id ? connections[id] : undefined;
  const tab = tabs.find(tab => tab.id === parts[3])?.id ?? "general";
  const serverPath = `settings/servers/${id}`;
  const link = (to: string, label: string) => <a href={`#${to}`}>{label}</a>;
  const title = adding ? "Add server" : id ? owner?.label ?? "Server unavailable" : section === "servers" ? "Servers" : section === "appearance" ? "Appearance" : "Settings";
  return <main className="page settings-page settings-workspace settings-parity">
    {section && <a className="settings-back-link" href={section === "servers" ? "#machines" : "#settings"}><ArrowLeft size={14} />{section === "servers" ? "Machines" : "Settings"}</a>}
    <div className="page-heading">{(!section || section === "appearance") && <span className="settings-header-icon" aria-hidden="true"><SlidersHorizontal size={20} /></span>}{id && !adding && <span className="settings-header-icon"><Server size={20} /></span>}<div className="settings-header-copy"><h1 ref={heading} className={id && !adding ? "server-name" : undefined} tabIndex={-1}>{title}</h1><p>{id && !adding ? "Server settings" : adding ? "Connect an installation or inspect a host over SSH." : section === "servers" ? "Open a server to manage its connection, models and access." : "Preferences for this Mac, independent of your servers."}</p></div>
      {id && !adding && connection && <div className="settings-header-actions"><Badge tone={connection.connected ? 'success' : connection.updateRequired ? 'warning' : 'neutral'}>{connection.busy ? 'Working…' : connection.connected ? 'Connected' : connection.updateRequired ? 'Update required' : connection.info?.lifecycle?.state === 'paused' ? 'Paused' : connection.reconnecting ? 'Reconnecting' : connection.connecting ? 'Connecting' : 'Offline'}</Badge><Button variant="ghost" className="ui-close" aria-label="Reconnect" title="Refresh connection" disabled={connection.busy || connection.connecting || !nativeApp() || recordedPreview()} onClick={() => void connection.connect()}><RefreshCw size={18} /></Button></div>}
      {section === "servers" && !id && <a className="settings-add" href="#settings/servers/new"><Plus size={16} />Add server</a>}
    </div>
    {(!section || section === "appearance") && <><AppearanceSettings appearance={appearance} /><details className="ui-details"><summary>Automatic server update preferences</summary><AutomaticUpdatesSection /></details></>}
    {section === "servers" && !id && <div className="settings-link-list server-settings-list">
      {groups.filter(group => !group.archived).map(group => <a key={ownerKey(group.id)} href={`#settings/servers/${ownerKey(group.id)}`} data-server-id={ownerKey(group.id)}>
        <Server size={19} /><span><strong>{group.label}</strong><small>{connections[ownerKey(group.id)]?.info?.endpoint || "Connection not configured"}</small></span>
        <span className="server-row-status"><span className={`status-dot ${group.connected ? "online" : ""}`} />{group.connected ? "Connected" : "Offline"}</span><ChevronRight size={16} />
      </a>)}
    </div>}
    {adding && connections.legacy && <EnvironmentSettings key="new" mode="add" registry={registry} connection={connections.legacy} label="New server" mutate={mutate} refresh={refresh} />}
    {id && !adding && (!owner || !connection ? <p role="status">This saved connection is no longer available. Cached chats remain in All chats until the app closes. {link("machines", "Back to Machines")}</p> : <EnvironmentContext.Provider value={connection}>
      <nav className="server-settings-tabs" aria-label="Server settings">{tabs.map(item => <a key={item.id} href={`#${serverPath}/${item.id}`} aria-current={tab === item.id ? "page" : undefined}>{item.label}</a>)}</nav>

      <div className="settings-page-content" key={`${id}:${tab}`}>
        {connection.info?.pendingError && <p role="alert">Recovery storage requires attention: {connection.info.pendingError}. Mutations are blocked; recovery files are retained.</p>}
        {connection.error && <p className="error-text" role="alert">{connection.error}</p>}
        {connection.info?.pending && <div className="inline-notice pending-notice">This server has a command with an unknown outcome. Retry uses its original operation key.
          <Button disabled={connection.busy || connection.retired || !!connection.info?.pendingError || !nativeApp() || recordedPreview()} onClick={() => void connection.perform(() => connection.api.call("retry_command"), true)}>Retry same command</Button>
        </div>}
        {tab === "general" && <EnvironmentSettings mode="manage" registry={registry} connection={connection} label={owner.label} mutate={mutate} refresh={refresh}
          onDeleted={() => {
            if (settingsLocation().split("/")[2] === id) window.location.hash = "machines";
          }} />}
        {tab === "runtime" && <RuntimeSettings connection={connection} startRequested={parts[4] === "update"} />}
        <ConnectionSettings connection={connection} tab={tab} providerRequest={providerRequest} registry={registry} mutate={mutate} openChat={openChat} />
        {tab === "models" && <ProviderImport connection={connection} registry={registry} onSignIn={id => setProviderRequest({ id })} />}
        {tab === "setup" && connection.environmentId && <details className="ui-details"><summary>Installation & SSH setup</summary><ServerSetup environmentId={connection.environmentId} registry={registry} mutate={mutate} refresh={refresh} /></details>}
      </div>
    </EnvironmentContext.Provider>)}
  </main>;
}
