import { ServerUpdateIndicator } from './AutomaticUpdates';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  Code2,
  Globe,
  ClipboardList,
  Inbox,
  MessageSquare,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Shield,
  NotebookPen,
  CalendarClock,

  FileText,
  Search,
  Pin,
  PanelLeftClose,
  PanelLeftOpen,
  SquareTerminal,
} from "lucide-react";
import { nativeApp, recordedPreview } from "./api";
import type { Connection } from "./useConnection";
import { labelState, text, title, type ServerRecord } from "./types";
import { SidebarHistory, type ChatGroup, type OpenChat } from "./ChatHistory";
import TaskView from "./TaskView";
import Machines from "./server-terminal/Machines";
import { retainTerminals } from "./server-terminal/controller";
import { ImageViewerProvider } from "./image-viewer/ImageViewer";

import { preferredCloudModel } from "./models";
import { useAppearance, useMediaQuery, type Appearance } from "./appearance";
import { ConversationDetailContext } from './conversation-detail';
import { useSidebar } from "./useSidebar";
import { rememberWorkingLocation, type WorkingPage, type WorkingLocation } from "./startup-navigation";
import ComposerContext from "./ComposerContext";
import { ComposerModelSelect, ControlMode } from './ComposerControls';
import { modeBlocker, type ControlMode as Mode } from './control-mode';
import TerminalPane from './server-terminal/TerminalPane';
import ErrorBoundary from './ErrorBoundary';
import WorkspaceView, { isWorkspaceSection } from "./WorkspaceViews";

const navigation = [
  {
    id: "home",
    title: "Tasks",
    icon: "square.grid.2x2",
    glyph: ClipboardList,
  },

  { id: "machines", title: "Machines", icon: "server.rack", glyph: Server },
  { id: "outputs", title: "Library", icon: "doc.on.doc", glyph: FileText },
  { id: "automations", title: "Automations", icon: "clock", glyph: CalendarClock },
  {
    id: "memory",
    title: "Memory",
    icon: "square.stack.3d.up",
    glyph: NotebookPen,
  },
];
const profileIcons = {
  code: Code2,
  browser: Globe,
  operations: Server,
  research: Globe,
  cowork: FileText,
  chat: MessageSquare,
};

import ModelPicker from './agent/ModelPicker';
import { chosenModel, type ModelRef } from './agent/types';

function Composer({
  connection,
  onCreated,
  initialProfile = "code",
  contextBar,
}: {
  contextBar: ReactNode;
  connection: Connection;
  onCreated: (id: string) => void;
  initialProfile?: string;
}) {
  const [goal, setGoal] = useState(""),
    [profile, setProfile] = useState(initialProfile),
    [model, setModel] = useState("");
  const [modeOverride, setMode] = useState<{ environment: Connection['environmentId']; mode: Mode }>();
  const mode = modeOverride && modeOverride.environment === connection.environmentId
    ? modeOverride.mode : connection.runtime?.defaultTaskMode ?? 'auto';
  const modeBlocked = modeBlocker(mode, connection.runtime);
  const [modelRef, setModelRef] = useState<ModelRef | null>(null);
  const managed = !!connection.runtime?.piManagement;
  const selectedRef = chosenModel(connection.agentCatalogue, modelRef);
  const selectedModel = preferredCloudModel(connection.models, model, connection.runtime?.model ?? null);
  const modelReady = managed ? !!selectedRef : !!selectedModel;
  const submit = async () => {
    if (
      !goal.trim() ||
      !!modeBlocked || recordedPreview() ||
      !modelReady ||
      connection.busy ||
      !connection.connected ||
      connection.info?.pending || connection.retired || !!connection.info?.pendingError
    )
      return;
    const id = crypto.randomUUID();
    const result = await connection.command("task.create", id, 0, {
      goal: goal.trim(),
      profile,
      mode,
      ...(managed && selectedRef ? { modelRef: { providerId: selectedRef.providerId, modelId: selectedRef.modelId } } : { model: selectedModel }),
    });
    if (result) {
      setGoal("");
      onCreated(id);
    }
  };
  return (
    <div className="new-work">
      <h1 className="sr-only">New task</h1>
      <div className="profile-tabs" role="group" aria-label="Task profile">
        {(["code", "browser", "operations", "research", "chat"] as const).map(
          (value) => {
            const Icon = profileIcons[value];
            return (
              <button
                aria-pressed={profile === value}
                key={value}
                onClick={() => setProfile(value)}
              >
                <Icon size={15} />
                {value === "code"
                  ? "Code"
                  : value[0].toUpperCase() + value.slice(1)}
              </button>
            );
          },
        )}
      </div>
      <div className="composer-stack">
      {contextBar}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          aria-label="Task goal"
          autoFocus
          placeholder={
            profile === "operations"
              ? "Tell Outpost what to do across your servers…"
              : profile === "browser"
                ? "Describe what you want done in the browser…"
                : profile === "chat" ? "Describe what you want to talk through…"
                  : profile === "research" ? "Describe what to investigate or summarize…"
                    : "Describe a change, a problem, or something to build…"
          }
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="composer-toolbar">
          <ControlMode label="New task control mode" value={mode} runtime={connection.runtime} onModeChange={mode => setMode({ environment: connection.environmentId, mode })} disabled={!connection.connected || connection.busy || connection.retired || !!connection.info?.pending || !!connection.info?.pendingError || recordedPreview()} />
          <div className="composer-model-control">
          {managed ? <ModelPicker catalogue={connection.agentCatalogue} value={selectedRef} onChange={setModelRef} disabled={!connection.connected || connection.busy || !!connection.info?.pending || connection.retired || !!connection.info?.pendingError} /> : <ComposerModelSelect
            aria-label="Ollama model"
            title="Cloud models advertised by your connected Ollama server"
            value={selectedModel}
            disabled={!connection.models.length}
            onChange={(event) => setModel(event.target.value)}
          >
            {!connection.models.length && <option value="">No cloud models available</option>}
            {connection.models.map((name) => <option key={name} value={name}>{name}</option>)}
          </ComposerModelSelect>}
          </div>
          <button
            type="submit"
            className="send-button"
            aria-label="Start task"
            title="Start task"
            disabled={
              !goal.trim() ||
              !!modeBlocked || recordedPreview() ||
              !modelReady ||
              !connection.connected ||
              connection.busy ||
              connection.info?.pending || connection.retired || !!connection.info?.pendingError
            }
          >
            <ArrowUp size={18} />
          </button>
        </div>
      </form>
      </div>
      <p className="composer-note">
        {connection.retired ? "This connection is read-only. Choose a verified server in Machines." : !connection.connected ? "Connect this server to start a task." : !modelReady ? "Choose an available model to start. Manage providers in Machines." : null}
      </p>
    </div>
  );
}

const locationSnapshot = () => window.location.hash;
const subscribeLocation = (notify: () => void) => {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
};

function settingsSelection() {
  const hash = window.location.hash;
  return hash === "#machines" || /^#settings\/servers(?:\/|$)/.test(hash) ? "machines" : hash.startsWith("#settings") ? "connection" : null;
}

export default function App({ connection, initialTask, initialPage = "home", initialHash, restoringTask = false, onWorkingLocation, environmentNavigation, newTaskNavigation, draftConnection, draftLabel, renderSettings, groups, connections, sharedMemory, openChat, showHistory, history, dismissHistory, ownerLabel }: {
  initialPage?: WorkingPage; initialHash?: string; restoringTask?: boolean; onWorkingLocation: (location: WorkingLocation) => void;
  connection: Connection; initialTask: string | null; environmentNavigation: ReactNode; newTaskNavigation: ReactNode; renderSettings: (appearance: Appearance) => ReactNode;
  draftConnection: Connection | undefined; draftLabel: string; connections: Record<string, Connection>; sharedMemory: ReactNode;
  groups: ChatGroup[]; openChat: OpenChat; showHistory: () => void;
  history: ReactNode; dismissHistory: () => void; ownerLabel: string;
}) {
  const mounted = useRef(true);
  useEffect(retainTerminals, []);
  useEffect(() => () => { mounted.current = false; }, []);
  const appearance = useAppearance();
  const narrow = useMediaQuery("(max-width: 780px)");
  const [selection, setSelection] = useState<string>(() => {
    if (initialHash && !window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search + initialHash);
    return settingsSelection() ?? initialTask ?? initialPage;
  }),
    [searchOpen, setSearchOpen] = useState(false),
    [taskSearch, setTaskSearch] = useState("");
  const locationHash = useSyncExternalStore(subscribeLocation, locationSnapshot);
  const dismissHistoryRef = useRef(dismissHistory);
  dismissHistoryRef.current = dismissHistory;
  const [draftTerminalOpen, setDraftTerminalOpen] = useState(false);
  const draftTerminalButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setDraftTerminalOpen(false), [draftConnection?.environmentId, selection, history]);
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  useEffect(() => { if (initialTask && !settingsSelection()) setSelection(initialTask); }, [initialTask]);
  useEffect(() => {
    const update = () => { dismissHistoryRef.current(); setSelection(settingsSelection() ?? "home"); };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const [browserFullWindow, setBrowserFullWindow] = useState(false);
  const sidebar = useSidebar(appearance, narrow, browserFullWindow);
  const showingHistory = !!history;
  useEffect(() => { if (showingHistory) sidebar.dismiss(); }, [showingHistory]);
  useEffect(() => { setBrowserFullWindow(false); }, [selection, showingHistory]);
  const tasks = useMemo(
    () =>
      connection.records
        .filter((record) => record.kind === "task")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [connection.records],
  );
  const selectedTask = tasks.find((task) => task.id === selection);
  useEffect(() => {
    const missingLegacyServer = connection.environmentId === null && connection.info?.endpoint === "";
    if (restoringTask && selection === initialTask && (connection.connected || missingLegacyServer) && !connection.connecting && !selectedTask) setSelection("home");
  }, [restoringTask, selection, initialTask, connection.connected, connection.connecting, connection.environmentId, connection.info?.endpoint, selectedTask]);
  useEffect(() => {
    let location: WorkingLocation | undefined;
    if (showingHistory) location = { page: "history" };
    else if (selectedTask) location = { page: "task", environmentId: connection.environmentId, taskId: selectedTask.id };
    else if (selection === "connection" || selection === "machines") {
      location = { page: selection, hash: window.location.hash || (selection === "connection" ? "#settings" : "#machines") };
    } else if (selection === "home" || isWorkspaceSection(selection)) location = { page: selection };
    if (location) { rememberWorkingLocation(location); onWorkingLocation(location); }
  }, [selection, showingHistory, locationHash, connection.environmentId, selectedTask?.id, onWorkingLocation]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        if (browserFullWindow) {
          event.preventDefault();
          setBrowserFullWindow(false);
          return;
        }
        if (sidebar.peek) sidebar.dismiss();
      }
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === "n") {
        event.preventDefault();
        dismissHistory();
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
        setSelection("home");
        sidebar.dismiss();
        requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')?.focus());
      }
      if (event.key.toLowerCase() === "b" && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        if (browserFullWindow) setBrowserFullWindow(false);
        sidebar.toggle();
      }
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
        sidebar.reveal(true);
        requestAnimationFrame(() => document.getElementById("task-search")?.focus());
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [sidebar.visible, sidebar.pinned, sidebar.peek, sidebar.expanded, narrow, browserFullWindow]);
  const select = (id: string, settingsPath?: string) => {
    if (!mounted.current) return;
    dismissHistory();
    if (id === "connection" || id === "servers") window.location.hash = settingsPath ?? (id === "servers" ? "machines" : "settings");
    else if (id === "machines") window.location.hash = "machines";
    else window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setSelection(id === "servers" ? "machines" : id);
    sidebar.dismiss();
  };

  const composerConnection = selectedTask ? connection : draftConnection;
  const composerContext = <ComposerContext environmentNavigation={selectedTask ? environmentNavigation : newTaskNavigation}
    connected={!!composerConnection?.connected}
    reconnecting={!!composerConnection?.reconnecting}
    terminalToggle={!selectedTask && draftConnection && <button ref={draftTerminalButton} type="button" className="composer-terminal" aria-label="Terminal" title="Terminal" aria-expanded={draftTerminalOpen} aria-controls="draft-server-terminal" onClick={() => setDraftTerminalOpen(open => !open)}><SquareTerminal size={18} aria-hidden="true" /></button>}
    onReconnect={composerConnection ? () => void composerConnection.connect() : undefined}
    onSettings={() => select("servers", `settings/servers/${composerConnection?.environmentId ?? "legacy"}/models`)} />;
  const showingComposer = !history && (!!selectedTask || selection === "home" || selection === null);
  const showingSettings = !history && selection === "connection";
  const showingMachineSettings = selection === "machines" && /^#settings\/servers\/[^/]+/.test(locationHash);
  const status = showingComposer ? composerConnection : undefined;
  return (
    <ConversationDetailContext.Provider value={appearance.conversationDetail}>
    <div
      data-tauri-drag-region
      data-browser-full={browserFullWindow ? "true" : undefined}
      className={`app-shell web-shell ${nativeApp() && navigator.userAgent.includes("Macintosh") ? "desktop-window" : ""} ${narrow ? "sidebar-overlay" : "sidebar-push"} ${sidebar.present ? "sidebar-present" : ""} ${sidebar.compact ? "sidebar-compact" : ""} ${sidebar.visible ? "sidebar-visible" : "sidebar-hidden"}`}
    >
        {narrow && !browserFullWindow && <button className="sidebar-edge" aria-label="Show sidebar" aria-controls="app-sidebar" aria-expanded={sidebar.visible} onClick={() => sidebar.reveal(true)} onFocus={() => sidebar.reveal(true)} />}
        <aside className={`web-sidebar ${sidebar.compact ? "web-sidebar-compact" : ""}`} id="app-sidebar" ref={sidebar.panel} inert={!sidebar.visible} aria-hidden={!sidebar.visible} data-compact={sidebar.compact ? "true" : undefined} data-motion={sidebar.settled && sidebar.visible ? "open" : sidebar.visible ? "opening" : sidebar.present ? "closing" : "closed"} onPointerDownCapture={sidebar.pointerInteraction} onFocusCapture={sidebar.focus} onBlurCapture={() => requestAnimationFrame(sidebar.blur)}>
          {sidebar.compact ? (
            <div className="compact-sidebar-rail">
              <div className="compact-traffic-lights" data-tauri-drag-region />
              <div className="compact-rail-top">
                <button
                  className="compact-rail-button"
                  aria-controls="app-sidebar"
                  title="Expand sidebar (⌘B)"
                  onClick={sidebar.expand}
                >
                  <PanelLeftOpen size={17} aria-hidden="true" />
                  <span className="sr-only">Expand sidebar</span>
                </button>
                <button
                  className="compact-rail-button"
                  title="New task (⌘N)"
                  onClick={() => select("home")}
                >
                  <Plus size={17} aria-hidden="true" />
                  <span className="sr-only">New task</span>
                </button>
                <nav className="compact-rail-nav" aria-label="Main navigation">
                  <button
                    className="compact-rail-button"
                    title="Tasks"
                    aria-current={!history && (selection === "home" || !!selectedTask) ? "page" : undefined}
                    onClick={() => select("home")}
                  >
                    <ClipboardList size={17} aria-hidden="true" />
                    <span className="sr-only">Tasks</span>
                  </button>
                  <button
                    className="compact-rail-button"
                    title="Machines"
                    aria-current={!history && selection === "machines" ? "page" : undefined}
                    onClick={() => select("machines")}
                  >
                    <Server size={17} aria-hidden="true" />
                    <span className="sr-only">Machines</span>
                    <ServerUpdateIndicator navigation />
                  </button>
                  <button
                    className="compact-rail-button"
                    title="All chats"
                    aria-current={history ? "page" : undefined}
                    onClick={showHistory}
                  >
                    <MessageSquare size={17} aria-hidden="true" />
                    <span className="sr-only">All chats</span>
                  </button>
                </nav>
              </div>
              <div className="compact-rail-spacer" data-tauri-drag-region />
              <div className="compact-rail-bottom">
                {sidebar.nativeError && <p className="sr-only" role="status">{sidebar.nativeError}</p>}
                <button
                  className="compact-rail-button"
                  title="Find a task (⌘K)"
                  onClick={() => {
                    setSearchOpen(true);
                    sidebar.reveal(true);
                    requestAnimationFrame(() => document.getElementById("task-search")?.focus());
                  }}
                >
                  <Search size={17} aria-hidden="true" />
                  <span className="sr-only">Find a task</span>
                </button>
                <button
                  className="compact-rail-button connection-nav"
                  title="Settings"
                  aria-current={!history && selection === "connection" ? "page" : undefined}
                  onClick={() => select("connection")}
                >
                  <Settings size={17} aria-hidden="true" />
                  <span className="sr-only">Settings</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="sidebar-chrome" data-tauri-drag-region>
                <button className="icon-button" aria-label={sidebar.pinned ? "Collapse sidebar" : "Pin sidebar"} aria-controls="app-sidebar" title={sidebar.pinned ? "Collapse sidebar (⌘B)" : "Pin sidebar · keep open"} onClick={sidebar.pinned ? sidebar.close : sidebar.pin}>{sidebar.pinned ? <PanelLeftClose size={16} /> : <Pin size={15} />}</button>
              </div>

              <button className="new-task-button" onClick={() => select("home")}>
                <Plus size={16} />
                New task <span className="shortcut">⌘ N</span>
              </button>
              <div className="sidebar-content">
              <nav aria-label="Main navigation">
                {navigation.map((item) => (
                  <button
                    key={item.id}
                    aria-current={!history && (selection === item.id || (item.id === "home" && selectedTask)) ? "page" : undefined}
                    onClick={() => select(item.id)}
                  >
                    <item.glyph size={16} />
                    {item.title}{item.id === "machines" && <ServerUpdateIndicator navigation />}

                  </button>
                ))}
                <button aria-current={history ? "page" : undefined} onClick={showHistory}><MessageSquare size={16} />All chats</button>
              </nav>
              <div className="sidebar-section"><span>Chats by server</span><button className="icon-button" aria-label="Find a task" title="Find a task" onClick={() => setSearchOpen(!searchOpen)}><Search size={14} /></button></div>
              {searchOpen && <input id="task-search" className="task-search" aria-label="Find a task" placeholder="Find a task…" value={taskSearch} onChange={(event) => setTaskSearch(event.target.value)} autoFocus />}
              <SidebarHistory groups={groups} connections={connections} selectedServer={connection.environmentId} selectedTask={!history ? selectedTask?.id : undefined} search={taskSearch} open={openChat} />
              </div>
              <div className="sidebar-bottom">{sidebar.nativeError && <p role="status">{sidebar.nativeError}</p>}{recordedPreview() && <p>Recorded server preview</p>}
              <button
                className="connection-nav"
                aria-label="Settings"
                aria-current={!history && selection === "connection" ? "page" : undefined}
                onClick={() => select("connection")}
              >
                <Settings size={16} aria-hidden="true" /><span>Settings</span><ChevronRight size={14} aria-hidden="true" />
              </button></div>
            </>
          )}
        </aside>
      <div data-owner-id={connection.environmentId ?? "legacy"} className={`main-shell ${selectedTask && !history ? "task-active" : ""}`} tabIndex={-1} onPointerDown={() => { if (sidebar.peek) sidebar.dismiss(); }}>

        {status?.error && (
          <div className="connection-error" role="alert">
            <span>{status.error}</span>
            {status.environmentId && status.updateRequired && (
              <button onClick={() => select("servers", `settings/servers/${status.environmentId}/runtime`)}>
                Update server
              </button>
            )}
            <button onClick={() => void status.connect()}>
              Retry connection
            </button>
          </div>
        )}
        {status?.info?.pending && (
          <div className="inline-notice pending-notice">
            A command has an unknown outcome. Retrying uses its original
            operation key.
            <button
              onClick={() =>
                void status.perform(() => status.api.call("retry_command"), true)
              }
              disabled={status.busy || status.retired || !!status.info?.pendingError}
            >
              Retry same command
            </button>
          </div>
        )}
        {history ? history : selectedTask ? (
          <ErrorBoundary scope="pane" paneName="Task" resetKey={`${connection.environmentId ?? 'legacy'}:${selectedTask.id}`} onSafeStart={() => select("home")} onSwitchServer={() => select("machines")}>
            <ImageViewerProvider key={connection.info?.deviceId} records={connection.records}>
              <TaskView
                key={`${connection.environmentId ?? 'legacy'}:${selectedTask.id}`}
                task={selectedTask}
                ownerLabel={ownerLabel}
                contextBar={composerContext}
                connection={connection}
                browserFullWindow={browserFullWindow}
                onBrowserFullWindowChange={setBrowserFullWindow}
              />
            </ImageViewerProvider>
          </ErrorBoundary>
        ) : selection === "home" || selection === null ? (
          <><main className="home">
            <div className="home-content">
              {draftConnection && <Composer connection={draftConnection} onCreated={id => {
                if (mounted.current && (currentSelection.current === "home" || currentSelection.current === null)) {
                  openChat(draftConnection.environmentId, id);
                }
              }} contextBar={composerContext} />}

            </div>
          </main>
          {draftTerminalOpen && draftConnection && (
            <ErrorBoundary scope="pane" paneName="Terminal" resetKey={`draft:${draftConnection.environmentId ?? 'legacy'}`}>
              <TerminalPane key={draftConnection.environmentId ?? 'legacy'} id="draft-server-terminal" environmentId={draftConnection.environmentId} label={draftLabel} onCollapse={() => { setDraftTerminalOpen(false); draftTerminalButton.current?.focus({ preventScroll: true }); }} />
            </ErrorBoundary>
          )}
          </>
        ) : selection === "machines" ? (
          showingMachineSettings ? (
            <ErrorBoundary scope="pane" paneName="Settings" resetKey={`${selection}:${locationHash}`} onSafeStart={() => select("home")} onSwitchServer={() => select("machines")}>
              {renderSettings(appearance)}
            </ErrorBoundary>
          ) : <Machines groups={groups} />
        ) : showingSettings ? (
          <ErrorBoundary scope="pane" paneName="Settings" resetKey={`${selection}:${locationHash}`} onSafeStart={() => select("home")} onSwitchServer={() => select("machines")}>
            {renderSettings(appearance)}
          </ErrorBoundary>
        ) : isWorkspaceSection(selection) ? (
          <WorkspaceView section={selection} groups={groups} connections={connections} sharedMemory={sharedMemory} openChat={openChat} />
        ) : (
          <main className="page"><p role="status">This chat is not available yet.</p></main>
        )}

      </div>
    </div>
    </ConversationDetailContext.Provider>
  );
}
