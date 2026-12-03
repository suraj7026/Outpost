import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowUp, Check, ChevronRight, Copy, Files, Globe, PanelRight, Pause, Play, Plus, ShieldCheck, Square, SquareTerminal } from 'lucide-react';
import { recordedPreview } from './api';
import type { Connection } from './useConnection';
import { text, title, type Json, type ServerRecord } from './types';
import ModelPicker from './agent/ModelPicker';
import { chosenModel, modelDisplayName, sameModel, type ModelRef } from './agent/types';
import WorkspacePanel from './workspace/WorkspacePanel';
import { useWorkspaceResize } from './workspace/useWorkspaceResize';
import type { WorkspaceOpenRequest, WorkspaceSelection } from './workspace/workspace-files';
import './workspace/task-workspace.css';
import TaskConversation from './TaskConversation';
import SubagentPanel from './subagents/SubagentPanel';
import { subagentRun, type SubagentRun } from './subagents/model';
import ActionReviewDialog from './ActionReviewDialog';
import { chatAttention } from './chat-attention';
import { ComposerRunContext } from './ComposerContext';
import { ControlMode } from './ComposerControls';
import { modeBlocker, modeChangeActive, pauseToChangeMode, savedControlMode, taskModeBlocker, type ControlMode as Mode } from './control-mode';
import MessageQueueTray from './MessageQueueTray';
import { queuedMessages, type QueuedMessage } from './queue-model';

import TaskRunControls from './TaskRunControls';
import { taskRunStatus, type TaskRunStatus } from './conversation-model';
import { friendlyBlocker, isBrowserControlBlocker } from './layman-copy';
import { useConversationScroll } from './useConversationScroll';
import { taskHandoff } from './task-handoff';

import './unified-task.css';
import ErrorBoundary from './ErrorBoundary';
import TerminalPane from './server-terminal/TerminalPane';

export { Action } from './TaskAction';

export default function TaskView({
  task,
  ownerLabel,
  connection,
  contextBar,
  browserFullWindow = false,
  onBrowserFullWindowChange,
}: {
  contextBar: ReactNode;
  task: ServerRecord;
  ownerLabel: string;
  connection: Connection;
  browserFullWindow?: boolean;
  onBrowserFullWindowChange?: (full: boolean) => void;
}) {
  const [reply, setReply] = useState('');
  const [contextCopy, setContextCopy] = useState<'idle' | 'basic' | 'detailed' | 'error'>('idle');
  const copyResetTimer = useRef<number | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [resourcePane, setResourcePane] = useState<'files' | 'subagent'>('files');
  const [workspaceTab, setWorkspaceTab] = useState<'document' | 'browser'>('document');
  const [browserTabRequest, setBrowserTabRequest] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runExpanded, setRunExpanded] = useState(false);
  const [handingBack, setHandingBack] = useState(false);
  const [browserResumeError, setBrowserResumeError] = useState('');
  const [reloadingTab, setReloadingTab] = useState(false);
  const [takingControl, setTakingControl] = useState(false);
  const runTrigger = useRef<HTMLButtonElement | null>(null);
  const splitOpen = resourcesOpen && !(resourcePane === 'subagent' && runExpanded);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const terminalOwner = connection.environmentId;
  const workspaceToggle = useRef<HTMLButtonElement>(null);
  const resourcesButton = useRef<HTMLButtonElement>(null);
  const [fileRequest, setFileRequest] = useState<WorkspaceOpenRequest | null>(null);
  const workspace = useWorkspaceResize({ open: splitOpen, scope: `${connection.environmentId ?? 'legacy'}:${task.id}` });

  const setFullWindow = useCallback((full: boolean) => {
    if (full) {
      setResourcePane('files');
      setRunExpanded(false);
      setResourcesOpen(true);
      setBrowserTabRequest(value => value + 1);
    }
    onBrowserFullWindowChange?.(full);
  }, [onBrowserFullWindowChange]);

  const openFile = useCallback((selection: WorkspaceSelection) => {
    setFileRequest(previous => ({ selection, sequence: (previous?.sequence ?? 0) + 1 }));
    setResourcePane('files');
    setRunExpanded(false);
    setResourcesOpen(true);
    onBrowserFullWindowChange?.(false);
  }, [onBrowserFullWindowChange]);

  const openBrowser = useCallback((full = false) => {
    setResourcePane('files');
    setRunExpanded(false);
    setResourcesOpen(true);
    setBrowserTabRequest(value => value + 1);
    onBrowserFullWindowChange?.(full);
  }, [onBrowserFullWindowChange]);

  const openSubagent = useCallback((run: SubagentRun, expanded: boolean, trigger: HTMLButtonElement) => {
    runTrigger.current = trigger;
    setSelectedRunId(run.parentToolId);
    setResourcePane('subagent');
    setRunExpanded(expanded);
    setResourcesOpen(true);
    onBrowserFullWindowChange?.(false);
  }, [onBrowserFullWindowChange]);

  const collapseTerminal = () => {
    setTerminalOpen(false);
    const focusTarget = splitOpen && workspace.singlePane ? workspaceToggle : terminalButton;
    focusTarget.current?.focus({ preventScroll: true });
  };
  const [reviewedAction, setReviewedAction] = useState<ServerRecord | null>(null);
  const [modelRef, setModelRef] = useState<ModelRef | null>(null);
  const managed = !!connection.runtime?.piManagement;
  const initialModel = text(task, 'model') ? { providerId: text(task, 'provider') || 'outpost-ollama', modelId: text(task, 'model') } : null;
  const selectedRef = chosenModel(connection.agentCatalogue, modelRef, initialModel);

  const input = useRef<HTMLInputElement>(null);
  const [changingMode, setChangingMode] = useState(false), [modeError, setModeError] = useState('');
  const modeWriting = useRef(false);
  const policy = connection.records.find(record => record.kind === 'policy' && record.id === task.id);
  const mode = savedControlMode(policy?.data.mode);
  const policyBlocker = taskModeBlocker(connection.records, task.id, connection.runtime);
  const modeActive = modeChangeActive(task, connection.records);
  const mutationBlocked = changingMode || connection.retired || !!connection.info?.pendingError || connection.busy || !connection.connected || Boolean(connection.info?.pending) || recordedPreview();
  const related = useMemo(() => connection.records.filter(record => text(record, 'taskId') === task.id), [connection.records, task.id]);
  const browserSession = useMemo(() => related.find(record => record.kind === 'browser'), [related]);
  const browserControlRecord = useMemo(() => related.find(record => record.kind === 'browser_control'), [related]);
  const browserHumanNotice = useMemo(
    () => related.find(record => record.kind === 'inbox' && text(record, 'category') === 'browser_human_needed' && text(record, 'state') === 'pending'),
    [related],
  );
  const browserState = browserSession ? text(browserSession, 'state') : '';
  const browserActive = ['starting', 'running', 'idle'].includes(browserState);
  const browserCrashed = browserActive && Boolean(browserSession?.data.crashed);
  const browserShowNonce = browserSession?.data.showNonce;
  const browserLayout = browserSession ? text(browserSession, 'layout') : '';
  const browserLayoutNonce = browserSession?.data.layoutNonce;
  const browserVisible = browserActive && browserSession?.data.visible === true;
  const browserLeaseState = browserControlRecord ? text(browserControlRecord, 'state') : '';
  const browserLeaseExpiresAt = typeof browserControlRecord?.data.expiresAt === 'number' ? browserControlRecord.data.expiresAt : 0;
  useEffect(() => {
    setBrowserResumeError('');
  }, [browserLeaseState, browserSession?.data.url]);
  const [leaseNow, setLeaseNow] = useState(() => Date.now());
  useEffect(() => {
    setLeaseNow(Date.now());
    if (browserLeaseState !== 'human' || browserLeaseExpiresAt <= 0) return;
    const remaining = browserLeaseExpiresAt - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setLeaseNow(Date.now()), Math.min(remaining + 250, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [browserLeaseState, browserLeaseExpiresAt]);
  const myDeviceId = connection.info?.deviceId ?? '';
  const browserLeaseLive = browserLeaseState === 'pending' || (browserLeaseState === 'human' && browserLeaseExpiresAt > leaseNow);
  const browserHeldByMe = Boolean(
    connection.connected &&
    !connection.retired &&
    browserActive &&
    myDeviceId &&
    browserControlRecord &&
    text(browserControlRecord, 'holder') === myDeviceId &&
    browserLeaseLive,
  );
  const hasBrowser = Boolean(connection.runtime?.browserDirect || browserSession);
  const seenBrowserShow = useRef(browserShowNonce);
  const seenBrowserLayout = useRef(browserLayoutNonce);
  const seenBrowserHandoff = useRef<string | undefined>(undefined);
  const browserHandoffId = browserHumanNotice?.id;
  useEffect(() => {
    const show = browserVisible && typeof browserShowNonce === 'number' && browserShowNonce > 0 &&
      browserShowNonce !== seenBrowserShow.current;
    const layoutChanged = browserActive && typeof browserLayoutNonce === 'number' && browserLayoutNonce > 0 &&
      browserLayoutNonce !== seenBrowserLayout.current;
    const handoff = browserHandoffId && browserHandoffId !== seenBrowserHandoff.current;
    seenBrowserShow.current = browserShowNonce;
    seenBrowserLayout.current = browserLayoutNonce;
    seenBrowserHandoff.current = browserHandoffId;
    if (show) {
      const targetFull = browserLayout === 'fullscreen' ? true : browserLayout === 'vertical' ? false : browserFullWindow;
      openBrowser(targetFull);
    } else if (handoff && !browserFullWindow) {
      openBrowser();
    } else if (
      layoutChanged &&
      resourcesOpen &&
      resourcePane === 'files' &&
      workspaceTab === 'browser' &&
      (browserLayout === 'fullscreen' || browserLayout === 'vertical')
    ) {
      setFullWindow(browserLayout === 'fullscreen');
    }
  }, [browserActive, browserVisible, browserShowNonce, browserLayout, browserLayoutNonce, browserHandoffId, browserFullWindow, openBrowser, resourcesOpen, resourcePane, workspaceTab, setFullWindow]);
  const selectedRun = useMemo(() => {
    let selected: SubagentRun | null = null;
    for (const record of related) {
      const run = subagentRun(record, task.id);
      if (run?.parentToolId === selectedRunId && (!selected || !run.legacy)) selected = run;
    }
    return selected;
  }, [related, selectedRunId, task.id]);
  const attention = useMemo(() => chatAttention(related, task.id), [related, task.id]);
  const attentionLabel = `${!connection.connected || connection.retired ? 'Last known: ' : ''}${attention.label}`;
  const reviewAction = useCallback((action: ServerRecord) => setReviewedAction(structuredClone(action)), []);
  const closeResources = useCallback(() => {
    onBrowserFullWindowChange?.(false);
    setResourcesOpen(false);
    setRunExpanded(false);
    requestAnimationFrame(() => {
      const trigger = resourcePane === 'subagent' ? runTrigger.current : null;
      const summary = trigger?.closest('details')?.querySelector('summary');
      const target = trigger?.isConnected && trigger.getClientRects().length ? trigger
        : summary instanceof HTMLElement && summary.getClientRects().length ? summary : workspaceToggle.current;
      target?.focus({ preventScroll: true });
    });
  }, [onBrowserFullWindowChange, resourcePane]);
  useEffect(() => {
    if (splitOpen && workspace.singlePane && document.activeElement instanceof HTMLElement && document.activeElement.closest('.conversation-column')) {
      workspaceToggle.current?.focus({ preventScroll: true });
    }
  }, [splitOpen, workspace.singlePane]);

  const state = text(task, 'state');
  const stopped = ['cancelled', 'completed'].includes(state);
  const resumable = ['paused', 'interrupted', 'failed', 'waiting_for_capacity'].includes(state);
  const modelSwitched = Boolean(managed && selectedRef && modelRef && !sameModel(selectedRef, initialModel));
  const selectedModelLabel = selectedRef
    ? modelDisplayName(connection.agentCatalogue?.models.find(model => sameModel(model, selectedRef))?.name ?? selectedRef.modelId)
    : '';
  const resumePayload = useMemo((): Record<string, Json> => {
    if (managed && selectedRef && (!initialModel || !sameModel(selectedRef, initialModel))) {
      return { modelRef: { providerId: selectedRef.providerId, modelId: selectedRef.modelId } };
    }
    return {};
  }, [initialModel, managed, selectedRef]);
  const retryLabel = modelSwitched ? `Try again with ${selectedModelLabel}` : 'Try again';

  const resumeTask = useCallback(async () => {
    if (mutationBlocked || !resumable || !!policyBlocker || !!modeError) return;
    await connection.command('task.resume', task.id, task.revision, resumePayload);
  }, [connection, modeError, mutationBlocked, policyBlocker, resumable, resumePayload, task.id, task.revision]);

  const handBackAndContinue = useCallback(async (instruction?: { text: string; modelRef?: ModelRef }) => {
    if (handingBack || mutationBlocked) return false;
    setBrowserResumeError('');
    setHandingBack(true);
    try {
      const latest = await connection.api.query<{
        controlEpoch?: string;
        control?: { leaseId: string; holder: string; state: string } | null;
      }>('browser.frame', { taskId: task.id, includeImage: false }).catch(() =>
        connection.api.query<{
          controlEpoch?: string;
          control?: { leaseId: string; holder: string; state: string } | null;
        }>('browser.frame', { taskId: task.id }).catch(() => null),
      );
      let alreadyResumed = false;
      if (
        latest?.controlEpoch &&
        latest.control?.leaseId &&
        latest.control.holder === (connection.info?.deviceId ?? '') &&
        ['pending', 'human'].includes(latest.control.state)
      ) {
        const res = await connection.api.browserRequest<{ resumed?: boolean; blocked?: string }>({
          type: 'release',
          taskId: task.id,
          epoch: latest.controlEpoch,
          leaseId: latest.control.leaseId,
          resume: !!instruction || !modelSwitched,
          ...(instruction ? { instruction } : {}),
        });
        if (res.blocked) {
          setBrowserResumeError(res.blocked);
          return false;
        }
        alreadyResumed = Boolean(res.resumed);
      }
      if (instruction) {
        if (!alreadyResumed) setBrowserResumeError('Outpost could not accept the message and return browser control. Your draft is still here.');
        return alreadyResumed;
      }
      if (!alreadyResumed && resumable && !policyBlocker && !modeError) {
        await connection.command('task.resume', task.id, task.revision, resumePayload);
      }
    } catch (error) {
      setBrowserResumeError(error instanceof Error ? error.message : 'Browser control could not be returned.');
    } finally {
      setHandingBack(false);
    }
    return false;
  }, [connection, handingBack, modeError, modelSwitched, mutationBlocked, policyBlocker, resumable, resumePayload, task.id, task.revision]);

  const reloadBrowserAndContinue = useCallback(async () => {
    if (reloadingTab || mutationBlocked) return;
    setBrowserResumeError('');
    setReloadingTab(true);
    try {
      const latest = await connection.api.query<{ controlEpoch?: string }>('browser.frame', { taskId: task.id, includeImage: false }).catch(() =>
        connection.api.query<{ controlEpoch?: string }>('browser.frame', { taskId: task.id }).catch(() => null),
      );
      let alreadyResumed = false;
      if (latest?.controlEpoch) {
        const res = await connection.api.browserRequest<{ resumed?: boolean; blocked?: string }>({
          type: 'reload',
          taskId: task.id,
          epoch: latest.controlEpoch,
          resume: resumable && !modelSwitched,
        });
        if (res.blocked) {
          setBrowserResumeError(res.blocked);
          return;
        }
        alreadyResumed = Boolean(res.resumed);
      }
      if (!alreadyResumed && resumable && !policyBlocker && !modeError) {
        await connection.command('task.resume', task.id, task.revision, resumePayload);
      }
    } catch (error) {
      setBrowserResumeError(error instanceof Error ? error.message : 'The browser tab could not be reloaded.');
    } finally {
      setReloadingTab(false);
    }
  }, [connection, modeError, modelSwitched, mutationBlocked, policyBlocker, reloadingTab, resumable, resumePayload, task.id, task.revision]);

  const takeBrowserControl = useCallback(async () => {
    if (takingControl || mutationBlocked) return;
    openBrowser(false);
    setTakingControl(true);
    try {
      const latest = await connection.api.query<{ controlEpoch?: string }>('browser.frame', { taskId: task.id, includeImage: false }).catch(() =>
        connection.api.query<{ controlEpoch?: string }>('browser.frame', { taskId: task.id }).catch(() => null),
      );
      if (latest?.controlEpoch) {
        await connection.api.browserRequest({
          type: 'take',
          taskId: task.id,
          epoch: latest.controlEpoch,
        }).catch(() => {});
      }
    } finally {
      setTakingControl(false);
    }
  }, [connection, mutationBlocked, openBrowser, takingControl, task.id]);

  // Live projections are immutable, including same-revision partial updates.
  // Compare references instead of serializing full payloads on every keystroke.
  const contentRevision = useRef({ records: related, state, value: 0 });
  if (contentRevision.current.state !== state || contentRevision.current.records.length !== related.length ||
      related.some((record, index) => record !== contentRevision.current.records[index])) {
    contentRevision.current = { records: related, state, value: contentRevision.current.value + 1 };
  }
  const contentVersion = String(contentRevision.current.value);
  const scroll = useConversationScroll(`${connection.environmentId ?? 'legacy'}:${task.id}`, contentVersion);
  const currentStatus = taskRunStatus(task, related);
  const runStatus: TaskRunStatus = connection.reconnecting
    ? { label: 'Reconnecting…', kind: 'review', active: false, transient: false }
    : !connection.connected
    ? { label: 'Offline · read-only', kind: 'error', active: false, transient: false }
    : connection.retired ? { label: 'Legacy read-only', kind: 'idle', active: false, transient: false }
    : connection.info?.pendingError || connection.info?.pending ? { label: 'Connection needs attention', kind: 'review', active: false, transient: false }
    : state === 'running' && currentStatus.kind === 'running' && !connection.streaming ? { ...currentStatus, label: 'Reconnecting stream', transient: false }
    : currentStatus;
  const messageQueueEnabled = Boolean(connection.runtime?.messageQueue);
  const queued = useMemo(() => queuedMessages(related, task.id), [related, task.id]);
  const editingQueueItem = useMemo(
    () => (editingQueueId ? queued.find(item => item.id === editingQueueId && item.state === 'queued') ?? null : null),
    [editingQueueId, queued],
  );
  useEffect(() => { setEditingQueueId(null); }, [task.id]);
  useEffect(() => {
    if (editingQueueId && !editingQueueItem) setEditingQueueId(null);
  }, [editingQueueId, editingQueueItem]);

  const browserTask = browserActive || text(task, 'profile') === 'browser';
  const primaryStops = runStatus.active && !reply.trim() && !editingQueueItem && !stopped;
  const willQueue = messageQueueEnabled && (
    runStatus.active ||
    browserHeldByMe ||
    ['queued', 'running', 'waiting_for_approval', 'waiting_for_login', 'waiting_for_human', 'waiting_for_payment_auth', 'reconciling'].includes(state) ||
    queued.length > 0
  );
  const steerHeld = browserLeaseLive || browserLeaseState === 'releasing' || state === 'waiting_for_approval';
  const sendContinues = browserHeldByMe || (resumable && !steerHeld);
  const canSteerNow = Boolean(connection.runtime?.steerAndRestart && messageQueueEnabled && !steerHeld && !sendContinues);
  const sendRestarts = canSteerNow && willQueue && modelSwitched;
  const sendLabel = primaryStops ? 'Stop task' : editingQueueItem ? 'Save queued message'
    : sendContinues ? 'Send & continue' : sendRestarts ? 'Send & restart' : willQueue ? 'Queue message' : 'Send message';
  useEffect(() => {
    setContextCopy('idle');
    if (copyResetTimer.current !== null) {
      window.clearTimeout(copyResetTimer.current);
      copyResetTimer.current = null;
    }
    return () => {
      if (copyResetTimer.current !== null) {
        window.clearTimeout(copyResetTimer.current);
        copyResetTimer.current = null;
      }
    };
  }, [task.id]);

  const contextCopyMessage = contextCopy === 'basic'
    ? 'Task context copied. Press again to include tool calls and args.'
    : contextCopy === 'detailed'
      ? 'Task context copied with tool calls and args.'
      : contextCopy === 'error'
        ? 'Could not copy task context.'
        : '';

  const contextCopyHint = contextCopy === 'basic'
    ? 'Copied · press again for tool calls'
    : contextCopy === 'detailed'
      ? 'Copied with tool calls'
      : contextCopy === 'error'
        ? 'Copy failed'
        : '';

  const copyTaskContext = async () => {
    const includeToolCalls = contextCopy === 'basic';
    if (copyResetTimer.current !== null) {
      window.clearTimeout(copyResetTimer.current);
      copyResetTimer.current = null;
    }
    try {
      await navigator.clipboard.writeText(taskHandoff(task, related, { includeToolCalls }));
      setContextCopy(includeToolCalls ? 'detailed' : 'basic');
      copyResetTimer.current = window.setTimeout(() => {
        setContextCopy('idle');
        copyResetTimer.current = null;
      }, includeToolCalls ? 2500 : 3500);
    } catch {
      setContextCopy('error');
    }
  };
  const restartWithModel = async () => {
    if (mutationBlocked || stopped || !!policyBlocker || !!modeError || (managed && !selectedRef)) return;
    const payload = {
      force: true,
      ...(managed && selectedRef ? { modelRef: { providerId: selectedRef.providerId, modelId: selectedRef.modelId } } : {}),
    };
    const result = await connection.command('task.resume', task.id, task.revision, payload);
    if (result) scroll.jumpToLatest();
  };
  const stop = () => {
    if (mutationBlocked || stopped) return;
    if (browserTask) {
      if (state !== 'paused') void connection.command('task.pause', task.id, task.revision);
      return;
    }
    if (confirm('Cancel this task? Completed changes will not be undone.')) {
      void connection.command('task.cancel', task.id, task.revision);
    }
  };
  const changeMode = async (next: Mode) => {
    if (!policy || next === mode || mutationBlocked || stopped || modeActive || modeWriting.current || modeError || modeBlocker(next, connection.runtime)) return;
    modeWriting.current = true; setChangingMode(true);
    try {
      const result = await connection.command('policy.change', task.id, policy.revision, { mode: next });
      if (!result || result.kind !== 'policy' || result.id !== task.id || result.revision <= policy.revision || result.data.mode !== next)
        setModeError('Mode change was not confirmed. Refresh this task and inspect pending work before trying again.');
    } catch {
      setModeError('Mode change was not confirmed. Refresh this task and inspect pending work before trying again.');
    } finally { modeWriting.current = false; setChangingMode(false); }
  };
  const submit = async (delivery = sendRestarts ? 'steer' : 'follow_up') => {
    if (!reply.trim() || stopped || mutationBlocked || handingBack || policyBlocker || modeError || (managed && !selectedRef)) return;
    const payload = {
      text: reply.trim(),
      ...(managed && selectedRef ? { modelRef: { providerId: selectedRef.providerId, modelId: selectedRef.modelId } } : {}),
    };
    if (editingQueueItem) {
      const result = await connection.command('task.queue.update', editingQueueItem.id, editingQueueItem.revision, payload);
      if (result) { setReply(''); setEditingQueueId(null); }
      return;
    }
    if (sendContinues) {
      const sent = browserHeldByMe
        ? await handBackAndContinue(payload)
        : await connection.command('task.resume', task.id, task.revision, payload);
      if (sent) {
        setReply(current => current.trim() === payload.text ? '' : current);
        scroll.jumpToLatest();
      }
      return;
    }
    if (messageQueueEnabled) {
      const result = await connection.command('task.queue.enqueue', task.id, 0,
        delivery === 'steer' ? { ...payload, delivery } : payload);
      if (result) {
        setReply('');
        if (!willQueue || delivery === 'steer') scroll.jumpToLatest();
      }
      return;
    }
    const result = await connection.command('task.steer', task.id, task.revision, payload);
    if (result) { setReply(''); scroll.jumpToLatest(); }
  };
  const steerQueued = async (item: QueuedMessage) => {
    if (stopped || mutationBlocked || policyBlocker || modeError || item.state !== 'queued') return;
    if (editingQueueId === item.id) { setEditingQueueId(null); setReply(''); }
    const result = await connection.command('task.queue.steer', item.id, item.revision);
    if (result) scroll.jumpToLatest();
  };
  const moveQueuedUp = async (item: QueuedMessage) => {
    if (stopped || mutationBlocked || item.state !== 'queued') return;
    await connection.command('task.queue.move', item.id, item.revision, { direction: 'up' });
  };
  const editQueued = (item: QueuedMessage) => {
    if (stopped || mutationBlocked || item.state !== 'queued') return;
    setEditingQueueId(item.id);
    setReply(item.text);
    if (item.modelRef) setModelRef(item.modelRef);
    composerInput.current?.focus({ preventScroll: true });
  };
  const removeQueued = async (item: QueuedMessage) => {
    if (stopped || mutationBlocked || (item.state !== 'queued' && item.state !== 'steering')) return;
    if (editingQueueId === item.id) { setEditingQueueId(null); setReply(''); }
    await connection.command('task.queue.cancel', item.id, item.revision);
  };
  const clearQueued = async () => {
    if (stopped || mutationBlocked) return;
    if (editingQueueId) { setEditingQueueId(null); setReply(''); }
    await connection.command('task.queue.clear', task.id, 0);
  };

  const blockerText = text(task, 'blocker');
  const blockerNotice = stopped
    ? null
    : browserCrashed
      ? {
          kind: 'crashed' as const,
          title: 'The browser tab stopped responding',
          badge: 'Paused',
          body: 'The tab crashed while loading this page. Reload to retry, or step into Chrome directly.',
        }
      : browserHeldByMe
        ? {
            kind: 'takeover' as const,
            title: 'You’re in control of Chrome',
            badge: 'Live',
            body: 'Outpost is paused while you click, type, or sign in. Hand control back whenever you’re ready to continue.',
          }
        : browserHumanNotice && browserActive
          ? {
              kind: 'human_needed' as const,
              title: text(browserHumanNotice, 'title') || 'Browser needs your input',
              badge: 'Paused',
              body: text(browserHumanNotice, 'body') || 'Take control of Chrome to complete this step, then hand back to continue.',
            }
          : blockerText && state !== 'verifying' && !isBrowserControlBlocker(blockerText)
            ? friendlyBlocker(blockerText)
            : null;
  const canExpandBrowser = hasBrowser && resourcePane === 'files' && workspaceTab === 'browser';
  const workspaceStage: 'closed' | 'split' | 'full' = !resourcesOpen
    ? 'closed'
    : browserFullWindow
      ? 'full'
      : 'split';
  const toggleLabel = !resourcesOpen
    ? 'Open workspace'
    : browserFullWindow
      ? 'Close workspace'
      : canExpandBrowser
        ? 'Open browser full window'
        : 'Close workspace';
  const cycleWorkspace = useCallback(() => {
    if (!resourcesOpen) {
      setRunExpanded(false);
      setResourcesOpen(true);
      onBrowserFullWindowChange?.(false);
      return;
    }
    if (canExpandBrowser && !browserFullWindow) {
      setFullWindow(true);
      requestAnimationFrame(() => workspaceToggle.current?.focus({ preventScroll: true }));
      return;
    }
    closeResources();
  }, [browserFullWindow, canExpandBrowser, closeResources, onBrowserFullWindowChange, resourcesOpen, setFullWindow]);

  const fullWindowCycleButton = (
    <button
      ref={workspaceToggle}
      type="button"
      className="task-workspace-toggle browser-full-cycle"
      data-workspace-stage="full"
      aria-label="Close workspace"
      title="Close workspace"
      aria-controls="task-resources"
      aria-expanded={true}
      onClick={cycleWorkspace}
    >
      <PanelRight size={20} aria-hidden="true" />
    </button>
  );

  return <section className="task-view task-unified workspace-enabled" data-browser-full={browserFullWindow ? 'true' : undefined} aria-label={`${ownerLabel || 'Workspace'}: ${title(task)}`}>
    <header className="task-workspace-heading">
      <h1 className="sr-only">{title(task)}</h1>
      {!resourcesOpen && attention.first && <button type="button" className="task-attention-indicator" data-cached={!connection.connected || connection.retired} title={attentionLabel} aria-label={`Review ${attentionLabel}`} onClick={() => attention.first && reviewAction(attention.first)}><ShieldCheck size={14} aria-hidden="true" /><span>{attentionLabel}</span></button>}
      {browserActive && !resourcesOpen && !browserFullWindow && (
        <button type="button" className="task-workspace-toggle" aria-label="Show live browser" title="Show live browser" onClick={() => openBrowser()}>
          <Globe size={18} aria-hidden="true" />
        </button>
      )}
      {!browserFullWindow && (
        <button
          ref={workspaceToggle}
          type="button"
          className="task-workspace-toggle"
          data-workspace-stage={workspaceStage}
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-controls={resourcePane === 'files' ? 'task-resources' : 'task-subagent-run'}
          aria-expanded={resourcesOpen}
          onClick={cycleWorkspace}
        >
          <PanelRight size={20} aria-hidden="true" />
        </button>
      )}
    </header>
    <div ref={workspace.columnsRef} className={`task-columns${splitOpen ? ' workspace-open' : ''}`} data-workspace-single={workspace.singlePane} data-resizing={workspace.dragging} style={{ '--workspace-chat-width': `${workspace.chatWidth}px` } as CSSProperties}>
      <div className="conversation-column" hidden={splitOpen && workspace.singlePane} inert={splitOpen && workspace.singlePane}>
        <div className="conversation" ref={scroll.viewportRef} tabIndex={0} aria-label="Conversation and execution evidence">
          <div className="conversation-content" ref={scroll.contentRef}>
            <TaskConversation
              records={related}
              connection={connection}
              taskState={state}
              hasTaskBlocker={Boolean(blockerNotice)}
              onReview={reviewAction}
              onOpenFile={openFile}
              onOpenSubagent={openSubagent}
              onRetryTask={resumable && !mutationBlocked && !policyBlocker && !modeError ? () => void resumeTask() : undefined}
              retryLabel={retryLabel}
              onOpenBrowser={hasBrowser ? () => openBrowser(false) : undefined}
              footer={<footer className="conversation-footer">
                <button type="button" className="task-context-copy" aria-label="Copy task context" title={contextCopyMessage || 'Copy task context (press twice for tool calls and args)'} onClick={() => void copyTaskContext()}>
                  {contextCopy === 'basic' || contextCopy === 'detailed' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                </button>
                {contextCopyHint && <span className="task-context-copy-hint" aria-hidden="true">{contextCopyHint}</span>}
                <span className="sr-only" role="status">{contextCopyMessage}</span>
              </footer>}
            />
            {blockerNotice && (
              <div className="task-status-card" role="status">
                <div className="task-status-card-main">
                  <div className="task-status-card-head">
                    <strong className="task-status-card-title">{blockerNotice.title}</strong>
                    <span className="task-status-pill" data-tone={blockerNotice.kind === 'takeover' || blockerNotice.kind === 'active' ? 'positive' : 'warning'}>
                      {blockerNotice.badge}
                    </span>
                  </div>
                  <p>{browserResumeError || blockerNotice.body}</p>
                  {'technical' in blockerNotice && blockerNotice.technical && (
                    <details className="task-status-technical">
                      <summary><ChevronRight size={12} className="disclosure" aria-hidden="true" />Technical details</summary>
                      <pre>{blockerNotice.technical}</pre>
                    </details>
                  )}
                </div>
                <div className="task-status-card-actions">
                  {blockerNotice.kind === 'crashed' ? (
                    <>
                      <button type="button" className="primary" disabled={reloadingTab || mutationBlocked} onClick={() => void reloadBrowserAndContinue()}>
                        {reloadingTab ? 'Reloading…' : 'Reload & try again'}
                      </button>
                      {hasBrowser && browserActive && (
                        <button type="button" className="task-status-ghost" disabled={takingControl || mutationBlocked} onClick={() => void takeBrowserControl()}>
                          {takingControl ? 'Taking control…' : 'Take control'}
                        </button>
                      )}
                      {hasBrowser && (
                        <button type="button" className="task-status-ghost" onClick={() => openBrowser(true)}>
                          Full window
                        </button>
                      )}
                    </>
                  ) : blockerNotice.kind === 'human_needed' ? (
                    <>
                      <button type="button" className="primary" disabled={takingControl || mutationBlocked} onClick={() => void takeBrowserControl()}>
                        {takingControl ? 'Taking control…' : 'Take control'}
                      </button>
                      {hasBrowser && (
                        <button type="button" className="task-status-ghost" onClick={() => openBrowser(true)}>
                          Full window
                        </button>
                      )}
                    </>
                  ) : blockerNotice.kind === 'takeover' ? (
                    <>
                      <button type="button" className="primary" disabled={handingBack || mutationBlocked || (resumable && (!!policyBlocker || !!modeError))} onClick={() => void handBackAndContinue()}>
                        {handingBack ? 'Handing back…' : 'Hand back & continue'}
                      </button>
                      {hasBrowser && (
                        <button type="button" className="task-status-ghost" onClick={() => openBrowser(true)}>
                          Full window
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {resumable && (
                        <button type="button" className="primary" disabled={mutationBlocked || !!policyBlocker || !!modeError} onClick={() => void resumeTask()}>
                          {retryLabel}
                        </button>
                      )}
                      {hasBrowser && (
                        <button type="button" className="task-status-ghost" onClick={() => openBrowser(false)}>
                          Open browser
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="composer-stack reply-composer-stack">
          <ComposerRunContext.Provider value={{
            controls: <TaskRunControls terminal={<button ref={terminalButton} type="button" className="composer-terminal" aria-label="Terminal" title="Terminal" aria-expanded={terminalOpen} aria-controls="chat-server-terminal" onClick={() => setTerminalOpen(open => !open)}><SquareTerminal size={18} aria-hidden="true" /></button>} status={runStatus} taskState={state} following={scroll.following} unseen={scroll.unseen} onJump={scroll.jumpToLatest} onStop={stop} canStop={!stopped && !primaryStops && !(browserTask && state === 'paused')} disabled={mutationBlocked}
              review={attention.first && <button type="button" className="review-shortcut" onClick={() => attention.first && reviewAction(attention.first)}>Review ({attention.total})</button>} />,
          }}>
            {contextBar}
          </ComposerRunContext.Provider>
          {!stopped && queued.length > 0 && (
            <MessageQueueTray
              items={queued}
              activeModel={initialModel}
              taskState={state}
              editingId={editingQueueItem?.id ?? null}
              disabled={mutationBlocked}
              steerBlocked={Boolean(policyBlocker || modeError || steerHeld)}
              onSteer={item => void steerQueued(item)}
              onMoveUp={item => void moveQueuedUp(item)}
              onEdit={editQueued}
              onRemove={item => void removeQueued(item)}
              onClear={() => void clearQueued()}
            />
          )}
          <div className="reply-composer">
            {editingQueueItem && (
              <div className="composer-queue-editing">
                <span>Editing queued message</span>
                <button
                  type="button"
                  className="composer-queue-editing-cancel"
                  onClick={() => { setEditingQueueId(null); setReply(''); }}
                >
                  Cancel
                </button>
              </div>
            )}
            <textarea ref={composerInput} aria-label="Message Outpost" placeholder={stopped ? 'This task is closed. Start a new task to continue.' : editingQueueItem ? 'Edit queued message…' : sendContinues || sendRestarts ? 'Give Outpost the next step…' : willQueue ? 'Queue a follow-up…' : 'Ask a follow-up, or give Outpost the next step…'} value={reply}
              onChange={event => setReply(event.target.value)} onKeyDown={event => {
                if (event.key === 'Escape' && editingQueueItem) { event.preventDefault(); setEditingQueueId(null); setReply(''); return; }
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(); }
              }} disabled={stopped} />
            <div className="composer-toolbar">
              <input ref={input} type="file" hidden onChange={event => {
                const file = event.target.files?.[0];
                if (file) void connection.perform(() => connection.api.upload(file, task.id));
                event.target.value = '';
              }} />
              <button className="icon-button" aria-label="Attach file" title="Attach file" disabled={mutationBlocked || stopped} onClick={() => input.current?.click()}><Plus size={18} /></button>
              {!stopped && <button type="button" className="icon-button" title={resumable ? (modelSwitched ? `Resume task with ${selectedModelLabel}` : 'Resume task') : 'Pause task'} aria-label={resumable ? 'Resume task' : 'Pause task'} disabled={mutationBlocked || (resumable && (!!policyBlocker || !!modeError))}
                onClick={() => { if (!mutationBlocked && (!resumable || (!policyBlocker && !modeError))) void connection.command(resumable ? 'task.resume' : 'task.pause', task.id, task.revision, resumable ? resumePayload : {}); }}>{resumable ? <Play size={18} /> : <Pause size={18} />}</button>}
              <button ref={resourcesButton} type="button" className="icon-button" aria-label="Files, changes and browser" title="Files, changes and browser" aria-controls="task-resources" aria-expanded={resourcesOpen && resourcePane === 'files'} onClick={() => {
                if (resourcesOpen && resourcePane === 'files') closeResources();
                else { setResourcePane('files'); setRunExpanded(false); setResourcesOpen(true); }
              }}><Files size={18} /></button>

              <ControlMode label="Task control mode" value={mode ?? 'full_control'} runtime={connection.runtime} onModeChange={next => void changeMode(next)} disabled={mutationBlocked || stopped || !mode || modeActive || !!modeError} reason={modeActive ? pauseToChangeMode : policyBlocker || modeError} />
              <div className="composer-model-control">{managed ? <ModelPicker catalogue={connection.agentCatalogue} value={selectedRef} onChange={setModelRef} disabled={mutationBlocked || stopped} /> : <span className="composer-model" title={text(task, 'model') || connection.runtime?.model || 'Server default'}>{modelDisplayName(text(task, 'model') || connection.runtime?.model || 'Server default')}</span>}</div>
              <button type="button" className="send-button" data-action={primaryStops ? 'stop' : 'send'}
                aria-label={sendLabel} title={sendLabel}
                onClick={() => { if (primaryStops) stop(); else void submit(); }}
                disabled={mutationBlocked || stopped || handingBack || (!primaryStops && (!reply.trim() || !!policyBlocker || !!modeError || (managed && !selectedRef)))}>
                {primaryStops ? <Square size={14} aria-hidden="true" /> : editingQueueItem ? <Check size={16} aria-hidden="true" /> : <ArrowUp size={17} aria-hidden="true" />}
              </button>
            </div>
          </div>
          {!stopped && !editingQueueItem && reply.trim() && willQueue && canSteerNow && (
            <div className="composer-model-restart">
              <button type="button" disabled={mutationBlocked || !!policyBlocker || !!modeError || (managed && !selectedRef)}
                onClick={() => void submit(sendRestarts ? 'follow_up' : 'steer')}>{sendRestarts ? 'Queue for later' : 'Steer now'}</button>
            </div>
          )}
          {!stopped && !reply.trim() && !editingQueueItem && !steerHeld && ['running', 'queued', 'reconciling'].includes(state) && modelSwitched && (
            <div className="composer-model-restart" role="status">
              <span>Next message uses {selectedModelLabel}.</span>
              <button
                type="button"
                disabled={mutationBlocked || !!policyBlocker || !!modeError}
                onClick={() => void restartWithModel()}
              >
                Stop &amp; continue with {selectedModelLabel}
              </button>
            </div>
          )}
          {modeActive && <p className="small" role="status">{pauseToChangeMode}</p>}
          {policyBlocker && <p className="small" role="status">{policyBlocker}</p>}
          {modeError && <p className="error-text" role="alert">{modeError}</p>}
        </div>
      </div>
      <WorkspacePanel
        key={`${connection.environmentId ?? 'legacy'}:${task.id}`}
        taskId={task.id}
        taskState={state}
        connection={connection}
        records={related}
        open={resourcesOpen && resourcePane === 'files'}
        request={fileRequest}
        onClose={closeResources}
        onReviewAction={reviewAction}
        browserFullWindow={browserFullWindow}
        onBrowserFullWindowChange={setFullWindow}
        browserTabRequest={browserTabRequest}
        onTabChange={setWorkspaceTab}
        fullWindowCycleButton={fullWindowCycleButton}
        canResumeAfterRelease={resumable && !mutationBlocked && !policyBlocker && !modeError}
        onResumeTask={resumeTask}
      />
      <SubagentPanel run={selectedRun} connected={connection.connected && !connection.retired} open={resourcesOpen && resourcePane === 'subagent'} expanded={runExpanded} onExpandedChange={setRunExpanded} onClose={closeResources} />
      {splitOpen && !workspace.singlePane && !browserFullWindow && <div className="task-workspace-divider" {...workspace.separatorProps} />}
    </div>
    {terminalOpen && (
      <ErrorBoundary scope="pane" paneName="Terminal" resetKey={`task:${terminalOwner ?? 'legacy'}:${task.id}`}>
        <TerminalPane key={terminalOwner ?? 'legacy'} id="chat-server-terminal" environmentId={terminalOwner} label={ownerLabel} onCollapse={collapseTerminal} />
      </ErrorBoundary>
    )}
    {reviewedAction && <ActionReviewDialog key={`${reviewedAction.id}:${reviewedAction.revision}`} snapshot={reviewedAction} connection={connection} onClose={() => setReviewedAction(null)} />}
  </section>;
}
