import {
  ArrowLeft, ArrowRight, Check, Ellipsis, Globe, Maximize, Minimize, MousePointer2, Plus,
  RectangleHorizontal, RectangleVertical, RotateCw, Square, X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { EnvironmentApi } from './api';
import {
  browserAddress,
  clampBrowserViewport,
  decodeBrowserFrame,
  type BrowserLease,
  type BrowserViewFrame,
  type BrowserViewState,
} from './browser-stream';
import BrowserAgentCursor from './BrowserAgentCursor';
import type { ServerRecord } from './types';
import './browser-viewer.css';

type Input = { action: string } & Record<string, unknown>;

const PAGE_KEYS = new Set([
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
]);

function tabAddress(url: string | undefined) { return url === 'about:blank' ? '' : url ?? ''; }

interface BrowserViewerProps {
  taskId: string;
  api: EnvironmentApi;
  connected: boolean;
  session: ServerRecord | undefined;
  controlRecord?: ServerRecord | undefined;
  otherOpenBrowserCount?: number;
  taskState?: string;
  supported: boolean;
  takeover?: boolean;
  deviceId?: string;
  active?: boolean;
  embedded?: boolean;
  fullWindow?: boolean;
  onFullWindowChange?: ((full: boolean) => void) | undefined;
  canResumeAfterRelease?: boolean;
  onResumeTask?: (() => Promise<void> | void) | undefined;
  filesButton?: ReactNode;
  fullWindowCycleButton?: ReactNode;
}

export default function BrowserViewer({
  taskId, api, connected, session, controlRecord, supported, takeover = false, deviceId = '',
  active = true, embedded = false, fullWindow = false, onFullWindowChange, taskState,
  canResumeAfterRelease, onResumeTask, otherOpenBrowserCount, filesButton, fullWindowCycleButton,
}: BrowserViewerProps) {
  const [view, setView] = useState<BrowserViewState | null>(null);
  const [frame, setFrame] = useState<BrowserViewFrame | null>(null);
  const [watchTab, setWatchTab] = useState<string>();
  const [socketState, setSocketState] = useState<'idle' | 'connecting' | 'live' | 'reconnecting'>('idle');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string>();
  const [visible, setVisible] = useState(() => !document.hidden);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sizeMenuOpen, setSizeMenuOpen] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [resizeTick, setResizeTick] = useState(0);
  const address = useRef<HTMLInputElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const dialogInput = useRef<HTMLInputElement>(null);
  const pageInput = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const sizeMenu = useRef<HTMLDetailsElement>(null);
  const resizeInFlight = useRef(false);
  const resizeCooldown = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const image = useRef<BrowserViewFrame | null>(null);
  const currentSocket = useRef<WebSocket | null>(null);
  const current = useRef({ sessionId: '', leaseId: '', tabId: '' });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const queued = useRef(0);
  const isComposing = useRef(false);
  const lostInput = useRef(0);
  const drag = useRef<{ pointer: number; x: number; y: number; frameId: string; button: number } | null>(null);
  const lastMove = useRef(0);
  const lastClick = useRef<{ at: number; x: number; y: number } | null>(null);

  const viewSessionId = view?.sessionId ?? null;
  const epoch = view?.controlEpoch;
  const recordLease = controlRecord?.data as BrowserLease | undefined;
  const lease = view?.control ?? recordLease;
  const held = lease && ['pending', 'human', 'releasing'].includes(lease.state);
  const mine = held && lease.holder === deviceId;
  const owns = Boolean(mine && lease.state === 'human');
  const blocked = Boolean(held && !mine);
  const tabs = view?.tabs ?? [];
  const agentTab = tabs.find(tab => tab.active);
  const tab = tabs.find(item => item.tabId === watchTab) ?? agentTab;
  const tabId = tab?.tabId;
  const shownFrame = frame?.sessionId === viewSessionId && frame?.tabId === tabId &&
    frame?.document === tab?.document && frame?.viewport === tab?.viewport ? frame : null;
  const interactive = Boolean(connected && active && owns && socketState === 'live' && shownFrame && !tab?.crashed && !tab?.dialog);
  current.current = { sessionId: viewSessionId ?? '', leaseId: owns ? lease?.leaseId ?? '' : '', tabId: tabId ?? '' };

  const setImage = useCallback((next: BrowserViewFrame | null) => {
    const previous = image.current;
    image.current = next;
    setFrame(next);
    if (previous) requestAnimationFrame(() => URL.revokeObjectURL(previous.url));
  }, []);

  useEffect(() => {
    const sync = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  const refresh = useCallback(async () =>
    api.query<BrowserViewState>('browser.frame', { taskId, includeImage: false }), [api, taskId]);

  useEffect(() => {
    if (!supported || !connected || !active) return;
    let alive = true;
    void refresh().then(state => { if (alive) setView(state); }).catch(() => {});
    return () => { alive = false; };
  }, [refresh, supported, connected, active, session?.data.state, controlRecord?.revision]);

  useEffect(() => {
    if (!active || !visible || !supported || !connected || !viewSessionId || !epoch || blocked) {
      setSocketState('idle');
      setImage(null);
      return;
    }
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const reconnect = () => {
      if (cancelled) return;
      setSocketState('reconnecting');
      retry = setTimeout(() => void connect(), Math.min(5_000, 300 * 2 ** Math.min(attempts++, 5)));
    };
    const connect = async () => {
      if (cancelled) return;
      if (!attempts) setSocketState('connecting');
      try {
        const { ticket } = await api.browserRequest<{ ticket: string }>({
          type: 'stream_ticket', taskId, epoch, sessionId: viewSessionId, ...(watchTab ? { tabId: watchTab } : {}),
        });
        const url = await api.browserStreamUrl(ticket);
        if (cancelled) return;
        const ws = new WebSocket(url);
        currentSocket.current = ws;
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          if (cancelled) return ws.close();
          attempts = 0;
          setSocketState('live');
        };
        ws.onmessage = event => {
          if (cancelled || currentSocket.current !== ws) return;
          if (typeof event.data === 'string') {
            try {
              const next = JSON.parse(event.data);
              if (next?.type === 'status' && next.sessionId === viewSessionId && Array.isArray(next.tabs)) {
                setView(previous => ({ ...previous, ...next }));
                if (watchTab && !next.tabs.some((item: { tabId: string }) => item.tabId === watchTab)) setWatchTab(undefined);
              }
            } catch { /* Ignore malformed server events. */ }
          } else if (event.data instanceof ArrayBuffer) {
            const next = decodeBrowserFrame(event.data);
            if (!next) return;
            if (next.sessionId !== viewSessionId) URL.revokeObjectURL(next.url);
            else setImage(next);
          }
        };
        ws.onclose = () => {
          if (currentSocket.current === ws) currentSocket.current = null;
          if (cancelled) return;
          void refresh().then(state => { if (!cancelled) setView(state); }).catch(() => {});
          reconnect();
        };
        ws.onerror = () => ws.close();
      } catch {
        reconnect();
      }
    };
    void connect();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      currentSocket.current?.close();
      currentSocket.current = null;
    };
  }, [active, visible, supported, connected, viewSessionId, epoch, blocked, watchTab, taskId, api, refresh, setImage]);

  useEffect(() => () => {
    if (image.current) URL.revokeObjectURL(image.current.url);
  }, []);

  useEffect(() => {
    setDraft(tabAddress(tab?.url));
  }, [tabId]);

  useEffect(() => {
    if (address.current !== document.activeElement) setDraft(tabAddress(tab?.url));
  }, [tab?.url]);

  const controlRequest = useCallback(async (type: string, args: Record<string, unknown> = {}) => {
    const controlEpoch = epoch ?? (await refresh()).controlEpoch;
    if (!controlEpoch) throw new Error('The browser connection is unavailable.');
    return api.browserRequest<BrowserLease & { resumed?: boolean; opened?: boolean; blocked?: string }>({ type, taskId, epoch: controlEpoch, ...args });
  }, [api, epoch, refresh, taskId]);

  const runControl = async (type: string, args: Record<string, unknown> = {}) => {
    if (pending) return;
    setError('');
    setPending(type);
    try {
      const result = await controlRequest(type, args);
      if (result.blocked) {
        setError(result.blocked);
        return;
      }
      if (type === 'release' && args.resume === true && result.state === 'released' && !result.resumed) await onResumeTask?.();
    } catch (fault) {
      setError(String(fault instanceof Error ? fault.message : fault));
    } finally {
      await refresh().then(setView).catch(() => {});
      setPending(undefined);
    }
  };

  useEffect(() => {
    if (!connected || !active || !mine || !lease?.leaseId || !epoch || !['pending', 'human'].includes(lease.state)) return;
    const keepAlive = setInterval(() => {
      void controlRequest('renew', { leaseId: lease.leaseId }).catch(() => {
        void refresh().then(setView).catch(() => {});
      });
    }, 45_000);
    return () => clearInterval(keepAlive);
  }, [connected, active, mine, lease?.state, lease?.leaseId, epoch, controlRequest, refresh]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const sync = (width: number, height: number) => {
      setStageSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) sync(rect.width, rect.height);
    };
    measure();
    const raf = requestAnimationFrame(measure);
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) sync(rect.width, rect.height);
    });
    observer.observe(element);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [active, fullWindow]);

  const stageViewport = useCallback(() => {
    const rect = stage.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : stageSize.width;
    const height = rect && rect.height > 0 ? rect.height : stageSize.height;
    if (width < 1 || height < 1) return null;
    return clampBrowserViewport(width, height);
  }, [stageSize.width, stageSize.height]);

  function openBrowserSession(url?: string) {
    const dims = stageViewport();
    void runControl('open', {
      ...(url ? { url } : {}),
      ...(dims ? { ...dims, layout: fullWindow ? 'fullscreen' : 'vertical' } : {}),
    });
  }

  const selectLayout = useCallback((nextFullWindow: boolean) => {
    if (sizeMenu.current) sizeMenu.current.open = false;
    setSizeMenuOpen(false);
    onFullWindowChange?.(nextFullWindow);
  }, [onFullWindowChange]);

  useEffect(() => {
    if (!sizeMenuOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (sizeMenu.current && event.target instanceof Node && !sizeMenu.current.contains(event.target)) {
        sizeMenu.current.open = false;
        setSizeMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [sizeMenuOpen]);

  const targetDims = stageSize.width > 0 && stageSize.height > 0
    ? clampBrowserViewport(stageSize.width, stageSize.height)
    : null;
  const targetWidth = targetDims?.width ?? 0;
  const targetHeight = targetDims?.height ?? 0;

  useEffect(() => {
    if (!active || !viewSessionId || !connected || blocked || !targetWidth || !targetHeight) return;
    const currentWidth = shownFrame?.width ?? view?.width ?? (typeof session?.data.width === 'number' ? session.data.width : 0);
    const currentHeight = shownFrame?.height ?? view?.height ?? (typeof session?.data.height === 'number' ? session.data.height : 0);
    if (currentWidth === targetWidth && currentHeight === targetHeight) return;

    const layout = fullWindow ? 'fullscreen' : 'vertical';
    const key = `${viewSessionId}:${layout}:${targetWidth}x${targetHeight}`;
    const sinceSame = resizeCooldown.current.key === key ? Date.now() - resizeCooldown.current.at : Infinity;
    const delayMs = resizeInFlight.current
      ? 220
      : sinceSame < 750
        ? Math.max(200, 750 - sinceSame)
        : 120;

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (resizeInFlight.current) {
        setResizeTick(value => value + 1);
        return;
      }
      resizeInFlight.current = true;
      resizeCooldown.current = { key, at: Date.now() };
      void controlRequest('resize', {
        sessionId: viewSessionId,
        ...(owns && lease?.leaseId ? { leaseId: lease.leaseId } : {}),
        layout,
        width: targetWidth,
        height: targetHeight,
      }).then(result => {
        const queued = Boolean((result as { queued?: boolean } | null)?.queued);
        if (!cancelled && queued) {
          setTimeout(() => { if (!cancelled) setResizeTick(value => value + 1); }, 650);
        }
      }).catch(() => {
        if (resizeCooldown.current.key === key) resizeCooldown.current = { key: '', at: 0 };
      }).finally(() => {
        resizeInFlight.current = false;
      });
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    active, blocked, connected, controlRequest, fullWindow, lease?.leaseId, owns,
    resizeTick, session?.data.height, session?.data.state, session?.data.width,
    shownFrame?.height, shownFrame?.width, targetHeight, targetWidth,
    view?.height, view?.width, viewSessionId,
  ]);

  function sendInput(input: Input, targetTab = tabId, frameId?: string) {
    if (!owns || !lease?.leaseId || !viewSessionId || !targetTab || queued.current >= 48) return;
    const claims = { sessionId: viewSessionId, leaseId: lease.leaseId, tabId: targetTab, ...(frameId ? { frameId } : {}), input };
    const before = lostInput.current;
    const send = async () => {
      if (current.current.sessionId !== claims.sessionId || current.current.leaseId !== claims.leaseId ||
          (input.action !== 'switch_tab' && input.action !== 'close_tab' && current.current.tabId !== claims.tabId) ||
          lostInput.current !== before) return;
      try {
        await controlRequest('input', claims);
      } catch (fault) {
        if (input.action === 'move') return;
        lostInput.current++;
        setError(String(fault instanceof Error ? fault.message : fault));
        void refresh().then(setView).catch(() => {});
      }
    };
    if (input.action === 'stop' || input.action === 'dialog') { void send(); return; }
    queued.current++;
    queue.current = queue.current.then(send).finally(() => { queued.current--; });
  }

  useEffect(() => {
    if (owns && watchTab && agentTab?.tabId === watchTab) setWatchTab(undefined);
  }, [owns, watchTab, agentTab?.tabId]);

  function selectTab(target: string) {
    if (owns) sendInput({ action: 'switch_tab' }, target);
    else setWatchTab(target === agentTab?.tabId ? undefined : target);
  }

  function sendAddress() {
    try {
      const url = browserAddress(draft);
      if (!url) return;
      setError('');
      address.current?.blur();
      if (viewSessionId) sendInput({ action: 'navigate', url });
      else openBrowserSession(url);
    } catch (fault) {
      setError(String(fault instanceof Error ? fault.message : fault));
    }
  }

  function viewportPoint(clientX: number, clientY: number, clamp = false) {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect || !shownFrame) return null;
    const scale = Math.min(rect.width / shownFrame.width, rect.height / shownFrame.height);
    if (scale <= 0) return null;
    const width = shownFrame.width * scale, height = shownFrame.height * scale;
    const x = (clientX - rect.left - (rect.width - width) / 2) / width;
    const y = (clientY - rect.top) / height;
    if (!clamp && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
    return { x: Math.max(0, Math.min(1000, x * 1000)), y: Math.max(0, Math.min(1000, y * 1000)) };
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!interactive || !shownFrame || event.button > 2 || (event.target instanceof Element && event.target.closest('.browser-page-message, .browser-page-dialog'))) return;
    const point = viewportPoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    pageInput.current?.focus({ preventScroll: true });
    drag.current = { pointer: event.pointerId, ...point, frameId: shownFrame.frameId, button: event.button };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    drag.current = null;
    if (!interactive || !start || start.pointer !== event.pointerId) return;
    const end = viewportPoint(event.clientX, event.clientY, true);
    if (!end) return;
    if (start.button === 0 && Math.hypot(end.x - start.x, end.y - start.y) >= 8) {
      sendInput({ action: 'drag', fromX: start.x, fromY: start.y, toX: end.x, toY: end.y }, tabId, start.frameId);
      return;
    }
    const previous = lastClick.current;
    const now = performance.now();
    const double = start.button === 0 && previous && now - previous.at < 330 && Math.hypot(end.x - previous.x, end.y - previous.y) < 8;
    lastClick.current = double ? null : { at: now, ...end };
    sendInput({ action: 'click', ...end, button: start.button === 2 ? 'right' : start.button === 1 ? 'middle' : 'left', double: Boolean(double) }, tabId, start.frameId);
  }

  function pageKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    event.stopPropagation();
    if (isComposing.current || !interactive) return;
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      address.current?.focus();
      address.current?.select();
      return;
    }
    const key = modifier && /^[axz]$/i.test(event.key)
      ? 'ControlOrMeta+' + event.key.toUpperCase()
      : event.key === 'Tab' && event.shiftKey ? 'Shift+Tab'
      : !modifier && PAGE_KEYS.has(event.key) ? event.key : undefined;
    if (key) {
      event.preventDefault();
      sendInput({ action: 'key', key });
    }
  }

  const canNavigate = supported && connected && !pending && (!viewSessionId || owns);
  const status = view?.session?.state ?? session?.data.state;
  const empty = !viewSessionId;
  const message = !connected ? 'Reconnect to view the server browser.'
    : !supported ? 'Update the server to use the new browser.'
    : blocked ? 'Another device has control of this browser.'
    : pending === 'open' || status === 'starting' ? 'Starting the server browser…'
    : tab?.crashed ? 'This tab crashed.'
    : empty ? status === 'interrupted' ? 'The session was interrupted. Open the browser again.' : 'Open the browser or enter an address.'
    : socketState === 'reconnecting' ? 'Reconnecting to the browser…'
    : !shownFrame ? 'Waiting for the webpage…' : '';

  return <section className={`browser-viewer${embedded ? ' browser-viewer-embedded' : ''}`} data-full-window={fullWindow} aria-label="Task browser"
    onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') {
        event.preventDefault(); event.stopPropagation();
        if (canNavigate) { address.current?.focus(); address.current?.select(); }
      }
    }}>
    <div className="browser-tab-strip">
      <div className="browser-tabs" role="tablist" aria-label="Browser tabs">
        {tabs.length === 0 && <div className="browser-tab" data-active="true"><span><Globe size={15} />New tab</span></div>}
        {tabs.map((item, index) => <div className="browser-tab" key={item.tabId} data-active={item.tabId === tabId}>
          <button type="button" role="tab" aria-selected={item.tabId === tabId} tabIndex={item.tabId === tabId ? 0 : -1}
            title={item.title || item.url} onClick={() => selectTab(item.tabId)}
            onKeyDown={event => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next = (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
              selectTab(tabs[next]!.tabId);
              const list = event.currentTarget.closest('[role="tablist"]');
              list?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            }}>
            <Globe size={15} aria-hidden="true" /><span>{item.title || tabAddress(item.url) || 'New tab'}</span>
          </button>
          <button type="button" className="browser-icon browser-tab-close" aria-label={'Close ' + (item.title || 'tab')}
            disabled={!owns} onClick={() => sendInput({ action: 'close_tab' }, item.tabId)}><X size={14} /></button>
        </div>)}
      </div>
      <button type="button" className="browser-icon" aria-label="New tab" title="New tab" disabled={!canNavigate}
        onClick={() => empty ? openBrowserSession() : sendInput({ action: 'new_tab' })}><Plus size={17} /></button>
      <div className="browser-tab-actions">
        {onFullWindowChange && <details ref={sizeMenu} className="browser-menu browser-size-menu" onToggle={event => setSizeMenuOpen(event.currentTarget.open)}>
          <summary className="browser-size-trigger" aria-label="Browser size" title="Browser size">
            {fullWindow ? <RectangleHorizontal size={14} aria-hidden="true" /> : <RectangleVertical size={14} aria-hidden="true" />}
            <span>{fullWindow ? 'Full screen' : 'Split'}</span>
          </summary>
          {sizeMenuOpen && <div className="browser-menu-items browser-size-items" role="menu" aria-label="Browser size options">
            <button type="button" role="menuitemradio" aria-checked={!fullWindow} onClick={() => selectLayout(false)}>
              <RectangleVertical size={14} aria-hidden="true" />
              <span className="browser-size-option-copy">
                <strong>Split view</strong>
                <small>{!fullWindow && targetDims ? `Fits pane · ${targetDims.width}×${targetDims.height}` : 'Matches split pane viewport'}</small>
              </span>
              {!fullWindow && <Check size={14} className="browser-size-check" aria-hidden="true" />}
            </button>
            <button type="button" role="menuitemradio" aria-checked={fullWindow} onClick={() => selectLayout(true)}>
              <RectangleHorizontal size={14} aria-hidden="true" />
              <span className="browser-size-option-copy">
                <strong>Full screen</strong>
                <small>{fullWindow && targetDims ? `Fits window · ${targetDims.width}×${targetDims.height}` : 'Matches full window viewport'}</small>
              </span>
              {fullWindow && <Check size={14} className="browser-size-check" aria-hidden="true" />}
            </button>
          </div>}
        </details>}
        {onFullWindowChange && <button type="button" className="browser-icon" aria-label={fullWindow ? 'Restore split view' : 'Expand browser'}
          title={fullWindow ? 'Restore split view' : 'Expand browser'} onClick={() => onFullWindowChange(!fullWindow)}>
          {fullWindow ? <Minimize size={17} /> : <Maximize size={17} />}
        </button>}
        {fullWindow ? fullWindowCycleButton : null}
      </div>
    </div>
    <div className="browser-toolbar">
      <div className="browser-history">
        <button type="button" className="browser-icon" aria-label="Back" title="Back" disabled={!owns || !tab?.canGoBack} onClick={() => sendInput({ action: 'back' })}><ArrowLeft size={17} /></button>
        <button type="button" className="browser-icon" aria-label="Forward" title="Forward" disabled={!owns || !tab?.canGoForward} onClick={() => sendInput({ action: 'forward' })}><ArrowRight size={17} /></button>
        <button type="button" className="browser-icon" aria-label={tab?.loading ? 'Stop loading' : 'Reload'} title={tab?.loading ? 'Stop loading' : 'Reload'} disabled={!owns || !tab}
          onClick={() => sendInput({ action: tab?.loading ? 'stop' : 'reload' })}>{tab?.loading ? <Square size={15} /> : <RotateCw size={16} />}</button>
      </div>
      <form className="browser-address" onSubmit={event => { event.preventDefault(); sendAddress(); }}>
        <Globe size={15} aria-hidden="true" />
        <input ref={address} aria-label="Search or enter a URL" placeholder="Search or enter a URL" autoComplete="off" spellCheck={false}
          value={draft} readOnly={!canNavigate} onChange={event => setDraft(event.target.value)} onBlur={() => setDraft(tabAddress(tab?.url))} />
      </form>
      {takeover && viewSessionId && <button type="button" className="browser-take-control"
        aria-label={owns ? 'Return to agent' : mine ? 'Taking control' : 'Take control'}
        title={owns ? 'Return to agent' : 'Take control'} disabled={!connected || blocked || Boolean(pending) || Boolean(mine && !owns)}
        onClick={() => owns ? void runControl('release', { leaseId: lease?.leaseId, resume: Boolean(canResumeAfterRelease || taskState === 'paused') })
          : void runControl('take', { ...(watchTab ? { tabId: watchTab } : {}) })}>
        <MousePointer2 size={15} /><span>{owns ? 'Return to agent' : mine ? 'Taking control…' : 'Take control'}</span>
      </button>}
      <details ref={menu} className="browser-menu" onToggle={event => setMenuOpen(event.currentTarget.open)}>
        <summary className="browser-icon" aria-label="More browser actions" title="More browser actions"><Ellipsis size={19} /></summary>
        {menuOpen && <div className="browser-menu-items" onClick={() => { if (menu.current) menu.current.open = false; }}>
          {watchTab && <button type="button" onClick={() => setWatchTab(undefined)}>Follow agent</button>}
          {filesButton}
          {(view?.otherOpenBrowserCount ?? otherOpenBrowserCount ?? 0) > 0 && <button type="button" disabled={!connected} onClick={() => void runControl('close_others')}>Close other idle browsers</button>}
          <button type="button" disabled={empty || blocked || !connected} onClick={() => void runControl('close')}>Close browser session</button>
        </div>}
      </details>
    </div>
    <div ref={stage} className="browser-page-stage" data-interactive={interactive} onPointerDown={pointerDown} onPointerUp={pointerUp}
      onPointerCancel={() => { drag.current = null; }}
      onPointerMove={event => {
        if (!interactive || !shownFrame || drag.current || queued.current || performance.now() - lastMove.current < 120) return;
        const point = viewportPoint(event.clientX, event.clientY);
        if (point) { lastMove.current = performance.now(); sendInput({ action: 'move', ...point }, tabId, shownFrame.frameId); }
      }}
      onWheel={event => {
        if (!interactive || !shownFrame || queued.current > 4) return;
        const point = viewportPoint(event.clientX, event.clientY);
        const clamp = (delta: number) => Math.max(-5000, Math.min(5000, event.deltaMode === 1 ? delta * 24 : delta));
        if (point) sendInput({ action: 'scroll', ...point, deltaX: clamp(event.deltaX), deltaY: clamp(event.deltaY) }, tabId, shownFrame.frameId);
      }}
      onContextMenu={event => { if (interactive) event.preventDefault(); }}>
      {shownFrame && !blocked && <img src={shownFrame.url} alt={tab?.title ? 'Webpage preview: ' + tab.title : 'Webpage preview'} draggable={false} />}
      <BrowserAgentCursor
        pointer={tab?.pointer}
        frameWidth={shownFrame?.width ?? 0}
        frameHeight={shownFrame?.height ?? 0}
        stageWidth={stageSize.width}
        stageHeight={stageSize.height}
        visible={Boolean(shownFrame && !blocked && !owns && !tab?.crashed && active && visible)}
      />
      {interactive && <textarea ref={pageInput} className="browser-page-input" aria-label="Remote webpage keyboard" autoComplete="off" spellCheck={false}
        onKeyDown={pageKey} onCompositionStart={() => { isComposing.current = true; }}
        onCompositionEnd={event => {
          isComposing.current = false;
          const value = event.currentTarget.value;
          event.currentTarget.value = '';
          if (value) sendInput({ action: 'text', text: value });
        }} onInput={event => {
          if (isComposing.current) return;
          const value = event.currentTarget.value;
          event.currentTarget.value = '';
          if (value) sendInput({ action: 'text', text: value });
        }} onPaste={event => {
          event.preventDefault();
          const text = event.clipboardData.getData('text/plain');
          if (text) sendInput({ action: 'text', text });
        }} />}
      {owns && tab?.dialog && <form className="browser-page-dialog" key={tab.dialog.id} role="alertdialog"
        aria-label="Webpage dialog" onSubmit={event => {
          event.preventDefault();
          sendInput({ action: 'dialog', dialogId: tab.dialog!.id, accept: true,
            ...(dialogInput.current ? { text: dialogInput.current.value } : {}) });
        }}>
        <p>{tab.dialog.message}</p>
        {tab.dialog.kind === 'prompt' && <input ref={dialogInput} aria-label="Reply to webpage" autoComplete="off" spellCheck={false} />}
        <div>
          {tab.dialog.kind !== 'alert' && <button type="button"
            onClick={() => sendInput({ action: 'dialog', dialogId: tab.dialog!.id, accept: false })}>Cancel</button>}
          <button type="submit">OK</button>
        </div>
      </form>}
      {(message || error) && <div className="browser-page-message" role={error ? 'alert' : 'status'}>
        <span>{error || message}</span>
        {error && <button type="button" onClick={() => setError('')}>Dismiss</button>}
        {empty && supported && connected && !pending && <button type="button" onClick={() => openBrowserSession()}>Open browser</button>}
        {tab?.crashed && owns && <button type="button" onClick={() => sendInput({ action: 'reload' })}>Reload tab</button>}
      </div>}
    </div>
  </section>;
}
