import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ClipboardPaste,
  Globe,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Play,
  Power,
  RotateCw,
  Undo2,
  X,
} from 'lucide-react';
import type RFB from '@novnc/novnc';
import type { EnvironmentApi } from './api';
import { nativeApp, recordedPreview } from './api';
import { formatBrowserAddress } from './layman-copy';
import type { ServerRecord } from './types';
import { text } from './types';
import './browser-viewer.css';

export interface BrowserControlLease {
  leaseId: string;
  holder: string;
  state: 'pending' | 'human' | 'releasing' | 'released' | 'expired';
  expiresAt: number;
}

interface BrowserFrame {
  unchanged?: boolean;
  session?: {
    state?: string;
    mode?: string;
    action?: string;
    url?: string;
    vnc?: boolean;
    width?: number;
    height?: number;
    crashed?: boolean;
    backend?: 'xvnc' | 'xvfb';
    resizable?: boolean;
  } | null;
  frame?: string | null;
  capturedAt: string | null;
  frameId?: string;
  width?: number;
  height?: number;
  tabs?: { tab: number; url: string; active: boolean }[];
  vncAvailable?: boolean;
  crashed?: boolean;
  backend?: 'xvnc' | 'xvfb';
  resizable?: boolean;
  control?: BrowserControlLease | null;
  controlEpoch?: string;
  openBrowserCount?: number;
  otherOpenBrowserCount?: number;
  serverNow?: number;
}

function clampViewport(width: number, height: number): { width: number; height: number } {
  const w = Math.max(480, Math.min(1920, Math.floor(width / 2) * 2));
  const h = Math.max(400, Math.min(1200, Math.floor(height / 2) * 2));
  return { width: w, height: h };
}

export function formatBrowserUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, '');
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '');
    return `${host}${path}`;
  } catch {
    return rawUrl;
  }
}

function parseLease(record: ServerRecord | undefined): BrowserControlLease | null {
  if (!record?.data) return null;
  const leaseId = text(record, 'leaseId');
  const holder = text(record, 'holder');
  const state = text(record, 'state') as BrowserControlLease['state'];
  const expiresAt = typeof record.data.expiresAt === 'number' ? record.data.expiresAt : 0;
  if (!leaseId || !holder || !['pending', 'human', 'releasing', 'released', 'expired'].includes(state)) return null;
  return { leaseId, holder, state, expiresAt };
}

export default function BrowserViewer({
  taskId,
  api,
  connected,
  session,
  controlRecord,
  otherOpenBrowserCount = 0,
  taskState = '',
  engine,
  takeover = false,
  deviceId = '',
  active: viewActive = true,
  embedded = false,
  fullWindow = false,
  onFullWindowChange,
  canResumeAfterRelease = false,
  onResumeTask,
  filesButton,
  fullWindowCycleButton,
}: {
  taskId: string;
  api: EnvironmentApi;
  connected: boolean;
  session: ServerRecord | undefined;
  controlRecord?: ServerRecord | undefined;
  otherOpenBrowserCount?: number;
  taskState?: string;
  engine?: string | null;
  takeover?: boolean;
  deviceId?: string;
  active?: boolean;
  embedded?: boolean;
  fullWindow?: boolean;
  onFullWindowChange?: (full: boolean) => void;
  canResumeAfterRelease?: boolean;
  onResumeTask?: () => Promise<void> | void;
  filesButton?: ReactNode;
  fullWindowCycleButton?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const [enlarged, setEnlarged] = useState(false);
  const [frame, setFrame] = useState<BrowserFrame | null>(null);
  const [liveLease, setLiveLease] = useState<BrowserControlLease | null>(() => parseLease(controlRecord));
  const [vncConnected, setVncConnected] = useState(false);
  const [vncBackend, setVncBackend] = useState<'xvnc' | 'xvfb'>('xvfb');
  const [vncError, setVncError] = useState('');
  const [vncRetry, setVncRetry] = useState(0);
  const [error, setError] = useState('');
  const [controlError, setControlError] = useState('');
  const [actionFeedback, setActionFeedback] = useState('');
  const [busyAction, setBusyAction] = useState<'open' | 'close' | 'close_others' | 'take' | 'release' | 'reload' | null>(null);
  const [now, setNow] = useState(Date.now());
  const [menuOpen, setMenuOpen] = useState(false);

  const dialog = useRef<HTMLDialogElement>(null);
  const enlargeButton = useRef<HTMLButtonElement>(null);
  const wasEnlarged = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const vncHost = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const vncConnectedRef = useRef(false);
  const interactiveRef = useRef(false);
  const alive = useRef(false);
  const sending = useRef(false);
  const current = useRef<BrowserFrame | null>(null);
  const clockOffsetRef = useRef(0);
  const includeImageParamSupported = useRef(true);
  const resizeSupported = useRef(true);
  const lastRequestedSize = useRef<{ width: number; height: number } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const morePopoverRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreTriggerId = useId();
  const morePopoverId = useId();

  const busy = busyAction !== null;

  // Sync live SSE browser_control record immediately (<50ms latency, zero poll wait).
  useEffect(() => {
    const next = parseLease(controlRecord);
    if (next) setLiveLease(next);
  }, [controlRecord?.id, controlRecord?.revision, controlRecord?.updatedAt]);

  useEffect(() => {
    if (!viewActive) {
      dialog.current?.close();
      setEnlarged(false);
      try { morePopoverRef.current?.hidePopover(); } catch { /* ignore */ }
    }
  }, [viewActive]);

  useEffect(() => {
    if (enlarged) dialog.current?.showModal();
    else if (wasEnlarged.current) enlargeButton.current?.focus({ preventScroll: true });
    wasEnlarged.current = enlarged;
  }, [enlarged]);

  const syncServerClock = (serverNow: unknown) => {
    if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
      clockOffsetRef.current = serverNow - Date.now();
    }
  };

  const measureStage = useCallback(() => {
    const el = stageRef.current;
    if (!el) return null;
    const width = el.clientWidth;
    const height = el.clientHeight;
    if (width < 200 || height < 200) return null;
    return clampViewport(width, height);
  }, []);

  const refreshStatus = useCallback(async (forceImage = false) => {
    const previous = current.current;
    const wantImage = forceImage || !vncConnectedRef.current;
    const payload: Record<string, string | boolean> = { taskId };
    if (previous?.frame && previous.frameId) payload.lastFrameId = previous.frameId;
    if (!wantImage && includeImageParamSupported.current) payload.includeImage = false;
    try {
      let next: BrowserFrame;
      try {
        next = await api.query<BrowserFrame>('browser.frame', payload);
      } catch (err) {
        if ('includeImage' in payload) {
          // Graceful backward compatibility with older servers whose Zod schema rejects includeImage.
          includeImageParamSupported.current = false;
          delete payload.includeImage;
          next = await api.query<BrowserFrame>('browser.frame', payload);
        } else {
          throw err;
        }
      }
      if (!alive.current) return null;
      syncServerClock(next.serverNow);
      const merged: BrowserFrame = next.unchanged && previous?.frame
        ? { ...previous, ...next, frame: previous.frame, frameId: next.frameId ?? previous.frameId }
        : next;
      current.current = merged;
      setFrame(merged);
      if (merged.control !== undefined) setLiveLease(merged.control ?? null);
      if (merged.backend === 'xvnc' || merged.backend === 'xvfb') setVncBackend(merged.backend);
      setError('');
      return merged;
    } catch {
      if (!alive.current) return null;
      setError('Remote browser status unavailable. Retrying…');
      return null;
    }
  }, [api, taskId]);

  // Lightweight status loop: zero-screenshot metadata poll (4s) when VNC is live, 1.2s JPEG fallback otherwise.
  useEffect(() => {
    alive.current = true;
    current.current = null;
    lastRequestedSize.current = null;
    setFrame(null);
    setLiveLease(parseLease(controlRecord));
    setError('');
    setControlError('');
    setVncError('');
    setVncConnected(false);

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let clock: ReturnType<typeof setInterval> | undefined;
    const canQuery = connected && viewActive && expanded && !recordedPreview();

    const tick = async () => {
      if (cancelled || !canQuery || document.hidden) return;
      await refreshStatus();
      if (!cancelled && !document.hidden) {
        timer = setTimeout(() => void tick(), vncConnectedRef.current ? 4000 : 1200);
      }
    };

    const onVisibility = () => {
      clearTimeout(timer);
      clearInterval(clock);
      if (document.hidden) return;
      if (canQuery) {
        setNow(Date.now());
        clock = setInterval(() => setNow(Date.now()), 1000);
        void tick();
      }
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      alive.current = false;
      clearTimeout(timer);
      clearInterval(clock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, taskId, connected, viewActive, expanded, deviceId, refreshStatus]);

  const state = frame?.session?.state ?? (session ? text(session, 'state') : '');
  const url = frame?.session?.url ?? (session ? text(session, 'url') : '');
  const active = ['starting', 'running', 'idle'].includes(state);
  const crashed = Boolean(frame?.crashed ?? frame?.session?.crashed ?? session?.data.crashed);
  const viewportWidth = frame?.width ?? (typeof session?.data.width === 'number' ? session.data.width : 1280);
  const viewportHeight = frame?.height ?? (typeof session?.data.height === 'number' ? session.data.height : 720);
  const lease = liveLease ?? frame?.control ?? null;
  const held = !!lease && ['pending', 'human', 'releasing'].includes(lease.state);
  const mine = held && lease.holder === deviceId;
  const serverNow = now + clockOffsetRef.current;
  const interactive = connected && active && mine && lease.state === 'human' && lease.expiresAt > serverNow;
  interactiveRef.current = interactive;
  const vncEpoch = frame?.controlEpoch ?? '';
  const vncReady = Boolean(connected && viewActive && expanded && active && frame?.vncAvailable && vncEpoch && nativeApp() && !recordedPreview());

  // Background-safe lease renewal: keeps your control lease alive even while switching to 1Password / OTP apps.
  useEffect(() => {
    if (!connected || !active || !mine || !lease || !['pending', 'human'].includes(lease.state) || !vncEpoch || recordedPreview()) {
      return;
    }
    let cancelled = false;
    const leaseId = lease.leaseId;
    const renewIfNeeded = async (force = false) => {
      if (cancelled) return;
      const remaining = lease.expiresAt - (Date.now() + clockOffsetRef.current);
      if (!force && remaining > 90_000) return;
      try {
        const renewed = await api.browserRequest<BrowserControlLease & { serverNow?: number }>({
          type: 'renew',
          taskId,
          epoch: vncEpoch,
          leaseId,
        });
        if (!cancelled && renewed && typeof renewed.expiresAt === 'number') {
          syncServerClock(renewed.serverNow);
          setLiveLease({ leaseId: renewed.leaseId, holder: renewed.holder, state: renewed.state, expiresAt: renewed.expiresAt });
          setControlError('');
        }
      } catch {
        if (!cancelled) setControlError('Control lease could not be renewed. Take control again if needed.');
      }
    };
    const interval = setInterval(() => void renewIfNeeded(false), 20_000);
    const onVisible = () => { if (!document.hidden) void renewIfNeeded(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, taskId, connected, active, mine, lease?.leaseId, lease?.state, lease?.expiresAt, vncEpoch]);

  // Sync RFB viewOnly live & immediately focus keyboard input whenever ownership flips.
  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = !interactive;
    if (interactive) {
      rfb.focus();
      requestAnimationFrame(() => rfbRef.current?.focus());
    }
  }, [interactive]);

  // Scale the live view while the agent works. Resize Chrome only during owner control.
  useEffect(() => {
    if (rfbRef.current) {
      rfbRef.current.resizeSession = interactive && vncBackend === 'xvnc';
    }
  }, [vncBackend, interactive]);

  // Connect embedded @novnc/novnc RFB canvas — never tears down when toggling Split <-> Full window.
  useEffect(() => {
    if (!vncReady || !vncHost.current) {
      if (rfbRef.current) {
        rfbRef.current.disconnect();
        rfbRef.current = null;
      }
      vncConnectedRef.current = false;
      setVncConnected(false);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let instance: RFB | null = null;
    const container = vncHost.current;

    const connectVnc = async () => {
      try {
        const ticketResult = await api.browserRequest<{ ticket: string; backend?: 'xvnc' | 'xvfb'; serverNow?: number }>({
          type: 'vnc_ticket',
          taskId,
          epoch: vncEpoch,
        });
        if (cancelled) return;
        syncServerClock(ticketResult.serverNow);
        const backend = ticketResult.backend === 'xvnc' ? 'xvnc' : 'xvfb';
        setVncBackend(backend);
        const wsUrl = await api.browserVncUrl(ticketResult.ticket);
        if (cancelled || !container) return;

        const { default: RFBClient } = await import('@novnc/novnc');
        if (cancelled || !container) return;

        container.innerHTML = '';
        instance = new RFBClient(container, wsUrl, { shared: true, wsProtocols: ['binary'] });
        instance.scaleViewport = true;
        instance.resizeSession = interactiveRef.current && backend === 'xvnc';
        instance.focusOnClick = true;
        instance.showDotCursor = true;
        instance.background = '#0f1011';
        instance.viewOnly = !interactiveRef.current;
        rfbRef.current = instance;

        instance.addEventListener('connect', () => {
          if (!cancelled) {
            vncConnectedRef.current = true;
            setVncConnected(true);
            setVncError('');
            if (interactiveRef.current) {
              instance?.focus();
              requestAnimationFrame(() => instance?.focus());
            }
          }
        });
        instance.addEventListener('disconnect', () => {
          if (!cancelled) {
            vncConnectedRef.current = false;
            setVncConnected(false);
            if (rfbRef.current === instance) rfbRef.current = null;
            retryTimer = setTimeout(() => {
              if (!cancelled) setVncRetry(value => value + 1);
            }, 2000);
          }
        });
        instance.addEventListener('clipboard', (event: Event) => {
          const detail = (event as CustomEvent<{ text?: string }>).detail;
          if (detail?.text && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(detail.text).catch(() => {});
          }
        });
      } catch {
        if (!cancelled) {
          vncConnectedRef.current = false;
          setVncConnected(false);
          setVncError('Live stream unavailable; showing snapshot fallback.');
          retryTimer = setTimeout(() => {
            if (!cancelled) setVncRetry(value => value + 1);
          }, 3000);
        }
      }
    };

    void connectVnc();
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      if (instance) {
        try { instance.disconnect(); } catch { /* ignore */ }
      }
      if (rfbRef.current === instance) rfbRef.current = null;
      vncConnectedRef.current = false;
      setVncConnected(false);
    };
  }, [api, taskId, vncReady, vncEpoch, enlarged, vncRetry]);

  const canDynamicResize = Boolean(frame?.resizable === true);

  // Dynamically resize remote Chrome display to match the exact Split / Full-window pane dimensions.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !interactive || !viewActive || !expanded || !vncEpoch || !canDynamicResize || !nativeApp() || recordedPreview()) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const scheduleResize = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (disposed || !resizeSupported.current || sending.current) return;
        const measured = measureStage();
        if (!measured) return;
        const prev = lastRequestedSize.current ?? { width: viewportWidth, height: viewportHeight };
        if (Math.abs(measured.width - prev.width) < 12 && Math.abs(measured.height - prev.height) < 12) {
          return;
        }
        lastRequestedSize.current = measured;
        try {
          const res = await api.browserRequest<{ width: number; height: number; serverNow?: number }>({
            type: 'resize',
            taskId,
            epoch: vncEpoch,
            width: measured.width,
            height: measured.height,
          });
          if (!disposed && res) {
            syncServerClock(res.serverNow);
            setFrame(prevFrame => prevFrame ? { ...prevFrame, width: res.width || measured.width, height: res.height || measured.height } : prevFrame);
          }
        } catch (err) {
          // Disable dynamic resize RPC only if an older server rejects it as invalid.
          if (/rejected|invalid/i.test(String(err))) {
            resizeSupported.current = false;
          }
        }
      }, 240);
    };

    const observer = new ResizeObserver(scheduleResize);
    observer.observe(stage);
    scheduleResize();
    return () => {
      disposed = true;
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [api, taskId, interactive, viewActive, expanded, vncEpoch, canDynamicResize, measureStage, viewportWidth, viewportHeight]);

  // Toolbar roving-tabindex fallback when native focusgroup is unsupported.
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || 'focusGroup' in HTMLElement.prototype) return;
    const getItems = () => [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.offsetParent !== null);
    const syncTabs = (activeEl?: Element | null) => {
      const items = getItems();
      if (!items.length) return;
      const target = activeEl && items.includes(activeEl as HTMLButtonElement) ? activeEl : items[0];
      for (const b of items) b.tabIndex = b === target ? 0 : -1;
    };
    syncTabs();
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLButtonElement) syncTabs(event.target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const items = getItems();
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (idx < 0) return;
      event.preventDefault();
      const rtl = getComputedStyle(bar).direction === 'rtl';
      const step = event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (idx + step + items.length) % items.length;
      syncTabs(items[next]);
      items[next]?.focus({ preventScroll: true });
    };
    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, [active, mine, fullWindow, busy]);

  // Overflow popover menu: sync aria-expanded, position fallback without CSS Anchor Positioning, and keyboard menu nav.
  useEffect(() => {
    const pop = morePopoverRef.current;
    const trigger = moreTriggerRef.current;
    const menu = moreMenuRef.current;
    if (!pop || !trigger || !menu) return;

    const nativeFocusgroup = 'focusGroup' in HTMLElement.prototype;
    if (!nativeFocusgroup) {
      menu.setAttribute('role', 'menu');
      menu.querySelectorAll('button:not([role])').forEach(btn => {
        btn.setAttribute('role', 'menuitem');
        (btn as HTMLButtonElement).tabIndex = -1;
      });
    }

    const onToggle = (event: Event) => {
      const openState = (event as ToggleEvent).newState === 'open';
      setMenuOpen(openState);
      if (openState) {
        if (!CSS.supports('position-area', 'block-end')) {
          const t = trigger.getBoundingClientRect();
          const m = pop.getBoundingClientRect();
          const below = t.bottom + 6 + m.height <= window.innerHeight - 12;
          pop.style.top = `${Math.max(12, below ? t.bottom + 6 : t.top - m.height - 6)}px`;
          pop.style.left = `${Math.max(12, Math.min(t.right - m.width, window.innerWidth - m.width - 12))}px`;
        }
        const first = menu.querySelector<HTMLButtonElement>('button:not(:disabled)');
        first?.focus({ preventScroll: true });
      }
    };

    const onMenuKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        try { pop.hidePopover(); } catch { /* ignore */ }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        try { pop.hidePopover(); } catch { /* ignore */ }
        trigger.focus({ preventScroll: true });
        return;
      }
      if (nativeFocusgroup || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (idx + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      event.preventDefault();
      items[next]?.focus({ preventScroll: true });
    };

    pop.addEventListener('toggle', onToggle);
    menu.addEventListener('keydown', onMenuKeyDown);
    return () => {
      pop.removeEventListener('toggle', onToggle);
      menu.removeEventListener('keydown', onMenuKeyDown);
    };
  }, [active, mine, interactive, taskState]);

  const closeMenu = () => {
    try { morePopoverRef.current?.hidePopover(); } catch { /* ignore */ }
  };

  const announce = (msg: string) => {
    setActionFeedback(msg);
    setTimeout(() => { if (alive.current) setActionFeedback(''); }, 3000);
  };

  const sendControl = async (
    type: 'open' | 'close' | 'close_others' | 'take' | 'release' | 'reload',
    options?: { resume?: boolean; ignoreCache?: boolean },
  ) => {
    if (sending.current || !connected || recordedPreview()) return;
    closeMenu();
    sending.current = true;
    setBusyAction(type);
    setControlError('');
    try {
      let latest = current.current;
      if (!latest?.controlEpoch) {
        latest = await refreshStatus();
      }
      if (!latest?.controlEpoch) {
        setControlError('Browser control channel is not ready yet. Try again in a moment.');
        return;
      }
      const measured = type === 'open' ? measureStage() : null;
      const activeLeaseId = lease?.leaseId ?? latest.control?.leaseId;
      const requestPayload: Record<string, unknown> = {
        type,
        taskId,
        epoch: latest.controlEpoch,
        ...(type === 'open' ? { url: 'https://www.google.com', ...(measured ? { width: measured.width, height: measured.height } : {}) } : {}),
        ...(type === 'release' && activeLeaseId ? { leaseId: activeLeaseId, ...(options?.resume !== undefined ? { resume: options.resume } : {}) } : {}),
        ...(type === 'reload' ? { ...(options?.ignoreCache ? { ignoreCache: true } : {}), ...(options?.resume ? { resume: true } : {}) } : {}),
      };
      const result = await api.browserRequest<Record<string, unknown>>(requestPayload);
      if (!alive.current) return;
      syncServerClock(result?.serverNow);
      if (result && typeof result.leaseId === 'string' && typeof result.state === 'string') {
        setLiveLease({
          leaseId: result.leaseId,
          holder: String(result.holder ?? deviceId),
          state: result.state as BrowserControlLease['state'],
          expiresAt: Number(result.expiresAt ?? 0),
        });
      } else if (type === 'close') {
        setLiveLease(null);
      }
      if (type === 'close_others') {
        const closed = typeof result?.closedCount === 'number' ? result.closedCount : 0;
        const skipped = typeof result?.skippedCount === 'number' ? result.skippedCount : 0;
        announce(
          closed > 0
            ? `Closed ${closed} open browser${closed === 1 ? '' : 's'} from other chats.${skipped > 0 ? ` (${skipped} busy/active kept open.)` : ''}`
            : skipped > 0
              ? `${skipped} other chat browser${skipped === 1 ? ' is' : 's are'} still actively in use.`
              : 'No idle browsers open in other chats.',
        );
      } else if (type === 'release' && options?.resume) {
        if (!result?.resumed && canResumeAfterRelease && onResumeTask) {
          await onResumeTask();
        }
        announce('Control returned — Outpost is resuming.');
      } else if (type === 'reload') {
        if (options?.resume && !result?.resumed && canResumeAfterRelease && onResumeTask) {
          await onResumeTask();
        }
        announce(options?.resume ? 'Tab reloaded — Outpost is continuing.' : 'Tab reloaded.');
      }
    } catch {
      if (alive.current) {
        setControlError(
          type === 'open'
            ? 'Could not launch Google Chrome on the server. Ensure the server update installed Chrome and Xvfb/Xvnc.'
            : type === 'close_others'
              ? 'Could not close browsers from previous chats. Ensure the server is updated and try again.'
              : type === 'reload'
                ? 'Could not reload the active tab. Try taking control to reload directly in Chrome.'
                : 'Browser control request did not confirm. Refresh and check ownership before retrying.',
        );
      }
    } finally {
      if (alive.current) await refreshStatus();
      sending.current = false;
      if (alive.current) setBusyAction(null);
    }
  };

  const handlePaste = useCallback(() => {
    closeMenu();
    if (!interactive || !rfbRef.current || !navigator.clipboard?.readText) return;
    void navigator.clipboard.readText().then(clip => {
      if (clip && rfbRef.current) {
        rfbRef.current.clipboardPasteFrom(clip);
        announce('Clipboard synced — press Ctrl+V in Chrome.');
      }
    }).catch(() => {
      announce('Clipboard unavailable.');
    });
  }, [interactive]);

  const fresh = !!frame?.capturedAt && now - Date.parse(frame.capturedAt) < 6000;
  const hasSnapshot = Boolean(connected && active && !error && !recordedPreview() && frame?.frame && fresh);
  const isLive = vncConnected || hasSnapshot;
  const displayUrl = url ? formatBrowserAddress(url) : '';

  const statusTone: 'live' | 'control' | 'warning' | 'danger' | 'idle' = !connected
    ? 'idle'
    : error || crashed
      ? 'warning'
      : interactive
        ? 'control'
        : held
          ? 'warning'
          : state === 'running'
            ? 'live'
            : active
              ? 'live'
              : 'idle';

  const status = !connected
    ? 'Offline'
    : crashed
      ? 'Tab crashed'
      : error
        ? 'Unavailable'
        : interactive
          ? 'Live control'
          : held
            ? (lease?.state === 'releasing' ? 'Handing back…' : 'Taking control…')
            : state === 'running'
              ? 'Agent active'
              : active
                ? (vncConnected ? 'Watching live' : 'Live view')
                : 'Ready';

  const ownership = !connected
    ? 'Offline · reconnect to use remote Chrome'
    : !active
      ? 'Click Open Browser to launch Google Chrome directly in this pane.'
      : crashed
        ? 'Paused · Reload tab or click Take control to step in'
        : !held
          ? lease?.state === 'expired'
            ? 'Control expired · click Resume or send a message to continue'
            : taskState === 'paused'
              ? 'Paused · Resume Outpost or click Take control to step in'
              : 'Watching live · click Take control to use your mouse and keyboard'
          : lease.state === 'pending'
            ? 'Waiting for the current agent action to finish…'
            : lease.state === 'releasing'
              ? 'Handing control back to Outpost…'
              : mine
                ? 'You control Chrome directly · click Hand back & continue when ready'
                : 'Another device controls this browser.';

  const message = !connected
    ? 'Offline. Reconnect to open or watch remote Chrome.'
    : recordedPreview()
      ? 'Recorded preview. Live remote Chrome requires the connected Outpost app.'
      : error || (state === 'closed'
        ? 'Chrome is closed. Your persistent profile, logins, and saved passwords are preserved.'
        : state === 'interrupted'
          ? 'Browser disconnected. Click Open Browser to relaunch Chrome.'
          : active
            ? 'Connecting to live Chrome display…'
            : 'Open remote Google Chrome anytime to search, browse, or sign into accounts.');

  const useFullWindowToggle = Boolean(embedded && onFullWindowChange);
  const canHandBack = connected && !!frame?.controlEpoch && !busy && (!held || (mine && lease?.state !== 'releasing'));
  const otherOpenCount = typeof frame?.otherOpenBrowserCount === 'number' ? frame.otherOpenBrowserCount : otherOpenBrowserCount;

  const content = (
    <>
      <div className="browser-heading-row browser-toolbar">
        {enlarged || embedded ? (
          <div className="browser-header-identity">
            {fullWindow && onFullWindowChange && (
              <button
                type="button"
                className="browser-back-to-chat"
                onClick={() => onFullWindowChange(false)}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                <span>Back to chat</span>
              </button>
            )}
            <div className="browser-url-pill" title={url || 'Remote Chrome'}>
              <Globe size={14} aria-hidden="true" />
              <span className="browser-viewer-url">{displayUrl || 'Remote Chrome'}</span>
            </div>
            <span className="browser-status-pill" data-tone={statusTone} data-live={isLive}>{status}</span>
          </div>
        ) : (
          <button className="browser-viewer-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
            <ChevronRight size={13} className={expanded ? 'expanded' : ''} />
            <Globe size={15} />
            <span>Remote Chrome</span>
          </button>
        )}

        <div
          ref={toolbarRef}
          className="browser-toolbar-actions"
          role="toolbar"
          aria-label="Browser controls"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        >
          {takeover && !active && (
            <button
              type="button"
              className="browser-control-toggle browser-control-primary"
              disabled={!connected || busy || recordedPreview()}
              onClick={() => void sendControl('open')}
            >
              {busyAction === 'open' ? 'Opening…' : 'Open Browser'}
            </button>
          )}
          {takeover && active && (
            <button
              type="button"
              className={`browser-control-toggle${mine ? ' browser-control-primary' : ''}`}
              disabled={!canHandBack}
              onClick={() => void sendControl(mine ? 'release' : 'take', mine ? { resume: true } : undefined)}
            >
              {busyAction === 'take'
                ? 'Taking control…'
                : busyAction === 'release'
                  ? 'Handing back…'
                  : mine
                    ? 'Hand back & continue'
                    : 'Take control'}
            </button>
          )}

          {active && (
            <>
              <button
                ref={moreTriggerRef}
                id={moreTriggerId}
                type="button"
                className="browser-icon-action icon-button"
                aria-label="More browser options"
                title="More browser options"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                popoverTarget={morePopoverId}
                disabled={!connected || recordedPreview()}
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </button>
              <div ref={morePopoverRef} id={morePopoverId} popover="auto" className="browser-more-popover">
                <div
                  ref={moreMenuRef}
                  className="browser-more-menu"
                  aria-labelledby={moreTriggerId}
                  {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
                >
                  {mine && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendControl('release', { resume: false })}
                    >
                      <Undo2 size={14} aria-hidden="true" />
                      <span>Return control (keep paused)</span>
                    </button>
                  )}
                  {!mine && (taskState === 'paused' || canResumeAfterRelease) && onResumeTask && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { closeMenu(); void onResumeTask(); }}
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>Resume Outpost</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy || (held && !mine)}
                    onClick={() => void sendControl('reload', { resume: !mine && (taskState === 'paused' || canResumeAfterRelease) })}
                  >
                    <RotateCw size={14} aria-hidden="true" />
                    <span>Reload tab</span>
                  </button>
                  {interactive && (
                    <button type="button" onClick={handlePaste}>
                      <ClipboardPaste size={14} aria-hidden="true" />
                      <span>Sync clipboard</span>
                    </button>
                  )}
                  <hr />
                  {otherOpenCount > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendControl('close_others')}
                    >
                      <Power size={14} aria-hidden="true" />
                      <span>
                        {busyAction === 'close_others'
                          ? 'Closing other browsers…'
                          : `Close other chat browsers (${otherOpenCount})`}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="browser-menu-danger"
                    disabled={busy || (held && !mine)}
                    onClick={() => void sendControl('close')}
                  >
                    <Power size={14} aria-hidden="true" />
                    <span>Close remote Chrome</span>
                  </button>
                </div>
              </div>
            </>
          )}

          {filesButton}

          <button
            ref={enlarged ? undefined : enlargeButton}
            type="button"
            className="browser-enlarge browser-icon-action icon-button"
            aria-label={useFullWindowToggle ? (fullWindow ? 'Exit full window' : 'Open browser full window') : (enlarged ? 'Close enlarged browser' : 'Enlarge browser view')}
            title={useFullWindowToggle ? (fullWindow ? 'Exit full window' : 'Open browser full window') : (enlarged ? 'Close enlarged browser' : 'Enlarge browser view')}
            onClick={() => {
              if (useFullWindowToggle) {
                onFullWindowChange?.(!fullWindow);
              } else {
                setExpanded(true);
                setEnlarged(value => !value);
              }
            }}
          >
            {useFullWindowToggle ? (fullWindow ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />) : (enlarged ? <X size={16} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />)}
          </button>
        </div>
        {fullWindow && fullWindowCycleButton}
      </div>

      {expanded && (
        <div className="browser-viewer-body">
          {controlError && <p className="browser-control-error" role="alert">{controlError}</p>}
          {vncError && !vncConnected && active && <p className="browser-control-note">{vncError}</p>}
          {active && /^https:\/\/accounts\.google\.com\/v3\/signin\/rejected(?:[/?#]|$)/i.test(url) && (
            <p className="browser-control-note" role="status">
              Google rejected sign-in in this task browser. Open the Google service in your regular browser to sign in there.
            </p>
          )}
          <p className="sr-only" role="status" aria-live="polite">{actionFeedback}</p>

          <div className="browser-workspace" data-controls={false}>
            <div className="browser-viewer-main">
              <div
                ref={stageRef}
                className="browser-frame"
                data-empty={!active}
                data-interactive={interactive}
                data-crashed={crashed}
              >
                {active ? (
                  <>
                    <div
                      ref={vncHost}
                      className="browser-vnc-stage"
                      data-connected={vncConnected}
                      aria-label={interactive ? 'Interactive remote Google Chrome screen' : 'Live remote Google Chrome stream'}
                    />
                    {!vncConnected && hasSnapshot && (
                      <img
                        src={`data:image/jpeg;base64,${frame?.frame}`}
                        draggable={false}
                        alt="Current screen of remote Google Chrome"
                      />
                    )}
                    {!vncConnected && !hasSnapshot && <p role="status">{message}</p>}

                    {crashed && (
                      <div className="browser-crash-banner" role="alert">
                        <p>
                          <strong>Outpost noticed this tab crashed.</strong>{' '}
                          Reload to reopen {displayUrl || 'this page'} cleanly.
                        </p>
                        <div className="browser-crash-actions">
                          <button
                            type="button"
                            className="browser-control-primary"
                            disabled={!connected || busy}
                            onClick={() => void sendControl('reload', { resume: !mine && taskState === 'paused' })}
                          >
                            {busyAction === 'reload' ? 'Reloading…' : 'Reload & continue'}
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="browser-empty-cta">
                    <p role="status">{message}</p>
                    <p className="browser-empty-sub">
                      {engine === 'chrome-x11' ? 'Desktop Chrome · persistent profile & saved logins' : 'Virtual display browser'}
                    </p>
                    {takeover && connected && !recordedPreview() && (
                      <>
                        <button
                          type="button"
                          className="browser-control-toggle browser-control-primary"
                          disabled={busy}
                          onClick={() => void sendControl('open')}
                        >
                          {busyAction === 'open' ? 'Launching Chrome…' : 'Open Remote Chrome'}
                        </button>
                        {otherOpenCount > 0 && (
                          <button
                            type="button"
                            className="browser-control-toggle"
                            disabled={busy}
                            onClick={() => void sendControl('close_others')}
                          >
                            {busyAction === 'close_others'
                              ? 'Closing previous browsers…'
                              : `Close ${otherOpenCount} open browser${otherOpenCount === 1 ? '' : 's'} from previous chats`}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="browser-viewer-footer">
                <span role="status" className="browser-footer-hint">
                  {state === 'running' && frame?.session?.action && !interactive ? frame.session.action : ownership}
                </span>
                <span className="browser-footer-meta">
                  {active && vncConnected && `Live ${viewportWidth}×${viewportHeight} · Saved logins`}
                  {active && !vncConnected && frame?.capturedAt && (
                    <time dateTime={frame.capturedAt}>
                      {viewportWidth}×{viewportHeight} · Updated {new Date(frame.capturedAt).toLocaleTimeString()}
                    </time>
                  )}
                  {!active && (engine === 'chrome-x11' ? 'Desktop Chrome · Saved logins' : 'Remote Chrome')}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return enlarged ? (
    <dialog
      ref={dialog}
      className="browser-viewer browser-viewer-dialog"
      data-empty={!active}
      aria-label="Remote Chrome"
      onCancel={event => {
        event.preventDefault();
        setEnlarged(false);
      }}
    >
      {content}
    </dialog>
  ) : (
    <section
      className={`browser-viewer${embedded ? ' browser-viewer-embedded' : ''}${fullWindow ? ' browser-viewer-full' : ''}`}
      aria-label="Remote Chrome"
    >
      {content}
    </section>
  );
}
