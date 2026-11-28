import { memo, useContext, useMemo, useRef, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowUpRight, ChevronRight, FileText, UserRound } from 'lucide-react';
import { workspaceLinkPath, writtenWorkspacePath, type WorkspaceSelection } from './workspace/workspace-files';
import { call } from './api';

import { text, type ServerRecord } from './types';
import type { Connection } from './useConnection';
import { groupConversation, linkedToolStreams, type ConversationGroup } from './conversation-model';
import { friendlyErrorCopy, isRawActionJson } from './layman-copy';
import ExecutionEntry from './ExecutionEntry';
import ActivityGroup, { type ActivityGroupMemory } from './ActivityGroup';
import { activityChunks, isExecutionRecord } from './activity-model';
import { ConversationDetailContext, ThinkingIndicator, useConversationDisclosure, type ExecutionViewState } from './conversation-detail';
import OutpostMark from './OutpostMark';
import SubagentCard from './subagents/SubagentCard';
import { isSubagentRecord, subagentRun, type SubagentRun } from './subagents/model';

type OpenSubagent = (run: SubagentRun, expanded: boolean, trigger: HTMLButtonElement) => void;

import Artifact from './image-viewer/Artifact';
import MarkdownImage from './image-viewer/MarkdownImage';

type MarkdownNode = { type: string; tagName?: string; children?: MarkdownNode[] };
function containsImage(node: MarkdownNode): boolean {
  return node.tagName === 'img' || Boolean(node.children?.some(containsImage));
}

const MessageText = memo(function MessageText({ record, onError, onOpenFile }: { record: ServerRecord; onError: Connection['setError']; onOpenFile?: (selection: WorkspaceSelection) => void }) {
  const taskId = text(record, 'taskId');
  const components = useMemo<Components>(() => ({
    img: ({ src, alt }) => <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} taskId={taskId} />,
    a: ({ href, children, node }) => node && containsImage(node)
      ? <span>{children}</span>
      : <a href={href} onClick={event => {
        event.preventDefault();
        const path = workspaceLinkPath(href);
        if (path && onOpenFile) onOpenFile({ kind: 'workspace', path });
        else if (href && /^https?:\/\//i.test(href)) void call('open_url', { url: href }).catch(error => onError(String(error)));
      }}>{children}</a>,
  }), [taskId, onError, onOpenFile]);
  return <div className="message-markdown"><Markdown remarkPlugins={[remarkGfm]} components={components}>{text(record, 'text')}</Markdown></div>;
});

function RunReasoning({ records }: { records: ServerRecord[] }) {
  const { open, setOpen } = useConversationDisclosure();
  const messages = records.filter(record => record.kind === 'message');
  const traces = messages.filter(message => text(message, 'thinking'));
  const latest = messages.at(-1);
  const active = !!latest && latest.data.streaming === true && !latest.data.interrupted && !text(latest, 'error') && !['error', 'aborted'].includes(text(latest, 'stopReason')) && !text(latest, 'text').trim();
  if (!traces.length && !active) return null;
  return <details className="thinking-block run-reasoning" open={open} onToggle={event => {
    if (event.currentTarget.open !== open) setOpen(event.currentTarget.open);
  }}><summary><ChevronRight size={13} className="disclosure" aria-hidden="true" /><ThinkingIndicator active={active} /><span>{active ? text(latest!, 'thinking') ? 'Thinking…' : 'Waiting for model output…' : 'Thinking'}</span><span className="small">{active ? 'In progress' : latest?.data.interrupted ? 'Interrupted' : 'Model-provided'}{traces.length > 1 ? ` · ${traces.length} segments` : ''}</span></summary>
    <div className="reasoning-segments">{traces.map(message => <pre key={message.id}>{text(message, 'thinking')}</pre>)}{active && !text(latest!, 'thinking') && <p className="small">No thinking trace has been provided yet.</p>}</div>
  </details>;
}


function Run({ group, connection, streams, taskState, hasTaskBlocker, onReview, onOpenFile, onOpenSubagent, onRetryTask, retryLabel, onOpenBrowser, footer }: {
  group: Extract<ConversationGroup, { kind: 'run' }>;
  connection: Connection;
  streams: Map<string, ServerRecord[]>;
  taskState?: string;
  hasTaskBlocker?: boolean;
  onReview: (record: ServerRecord) => void;
  onOpenFile?: (selection: WorkspaceSelection) => void;
  onOpenSubagent?: OpenSubagent;
  onRetryTask?: () => void;
  retryLabel?: string;
  onOpenBrowser?: () => void;
  footer?: ReactNode;
}) {
  const detail = useContext(ConversationDetailContext);
  const taskActive = ['running', 'queued', 'reconciling'].includes(taskState ?? '');
  const executionKeys = useRef(new Map<string, string>());
  const executionOrder = useRef(new Map<string, number>());
  const rowViews = useRef(new Map<string, ExecutionViewState>());
  const groupViews = useRef(new Map<string, ActivityGroupMemory>());
  const rowView = (key: string) => {
    let view = rowViews.current.get(key);
    if (!view) { view = {}; rowViews.current.set(key, view); }
    return view;
  };
  const executionKey = (record: ServerRecord) => {
    const linked = streams.get(record.id) ?? [];
    // Keep both the row and its group mounted when a stream acquires an action record.
    const aliases = [`${record.kind}:${record.id}`, ...linked.map(item => `tool_stream:${item.id}`)];
    if (record.kind === 'tool_stream' && text(record, 'actionId')) aliases.push(`action:${text(record, 'actionId')}`);
    const known = aliases.map(alias => executionKeys.current.get(alias)).filter((key): key is string => key !== undefined);
    // Both projections may already exist when their link arrives; retain the earlier row.
    const key = known.sort((a, b) => executionOrder.current.get(a)! - executionOrder.current.get(b)!)[0] ?? aliases[0];
    if (!executionOrder.current.has(key)) executionOrder.current.set(key, executionOrder.current.size);
    for (const alias of aliases) executionKeys.current.set(alias, key);
    return key;
  };
  const chunks = activityChunks(group.records);
  const render = (record: ServerRecord) => {
    if (isSubagentRecord(record)) {
      const run = subagentRun(record);
      if (!run) return <p key={record.id} className="small">Subagent run details unavailable.</p>;
      return <SubagentCard key={`subagent:${run.parentToolId}`} run={run} connected={connection.connected && !connection.retired}
        onOpen={(expanded, trigger) => onOpenSubagent?.(run, expanded, trigger)} />;
    }
    if (record.kind === 'artifact') return <div className="stream-artifact" id={`artifact-${record.id}`} key={record.id}><Artifact record={record} onReviewFile={onOpenFile ? () => onOpenFile({ kind: 'artifact', id: record.id }) : undefined} /></div>;
    if (record.kind !== 'message') {
      const key = executionKey(record);
      return <ExecutionEntry key={key} viewState={rowView(key)} record={record} streams={streams.get(record.id) ?? []} onReview={onReview} />;
    }
    const rawText = text(record, 'text');
    const rawError = text(record, 'error') || (text(record, 'stopReason') === 'error' ? 'Response failed.' : '');
    const interrupted = record.data.interrupted === true || text(record, 'stopReason') === 'aborted';
    const compact = detail === 'compact';
    const tuckedJson = compact && rawText.trim() && isRawActionJson(rawText);
    const errorNotice = rawError && compact ? friendlyErrorCopy(rawError) : null;
    return <div className="run-message" data-record-id={record.id} key={record.id}>
      {rawText.trim() && (tuckedJson ? (
        <details className="message-technical-json">
          <summary><ChevronRight size={13} className="disclosure" aria-hidden="true" />Technical output</summary>
          <pre tabIndex={0}>{rawText}</pre>
        </details>
      ) : (
        <MessageText record={record} onError={connection.setError} onOpenFile={onOpenFile} />
      ))}
      {interrupted && !errorNotice && <p className="small">Interrupted · partial output retained</p>}
      {rawError && (errorNotice ? (
        <div className="task-status-card" role="status">
          <div className="task-status-card-main">
            <div className="task-status-card-head">
              <strong className="task-status-card-title">{errorNotice.title}</strong>
              <span className="task-status-pill" data-tone={taskActive || errorNotice.kind === 'active' ? 'positive' : 'warning'}>
                {taskActive ? 'Retrying' : errorNotice.badge}
              </span>
            </div>
            <p>{errorNotice.body}</p>
            {errorNotice.technical && (
              <details className="task-status-technical">
                <summary><ChevronRight size={12} className="disclosure" aria-hidden="true" />Technical details</summary>
                <pre>{errorNotice.technical}</pre>
              </details>
            )}
          </div>
          {!taskActive && !hasTaskBlocker && (onRetryTask || onOpenBrowser) && (
            <div className="task-status-card-actions">
              {onRetryTask && <button type="button" className="primary" onClick={onRetryTask}>{retryLabel || 'Try again'}</button>}
              {onOpenBrowser && <button type="button" className="task-status-ghost" onClick={onOpenBrowser}>Open browser</button>}
            </div>
          )}
        </div>
      ) : (
        <p className="error-text">{rawError}</p>
      ))}
      {record.data.outputTruncated === true && <p className="small">Display limited to 128 KiB per text channel; full finalized context remains in the Pi session.</p>}
    </div>;
  };
  const firstRecord = group.records[0];
  const writtenFiles = [...new Set(group.records.map(writtenWorkspacePath).filter((path): path is string => Boolean(path)))];
  return <article className="message assistant conversation-run" data-run-id={group.id} aria-label="Outpost response">
    <div className="run-byline message-byline">
      <span className="message-avatar assistant-avatar" aria-hidden="true"><OutpostMark /></span>
      <span>Outpost</span>
      {firstRecord && <time dateTime={firstRecord.updatedAt}>{new Date(firstRecord.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
    </div>
    <div className="run-content">
      <RunReasoning records={group.records} />
      {chunks.map(chunk => {
        if (!isExecutionRecord(chunk[0])) return render(chunk[0]);
        const key = executionKey(chunk[0]);
        let memory = groupViews.current.get(key);
        if (!memory) { memory = {}; groupViews.current.set(key, memory); }
        return <ActivityGroup key={`activity:${key}`} records={chunk} memory={memory} rowStates={chunk.map(record => rowView(executionKey(record)))}>{chunk.map(render)}</ActivityGroup>;
      })}
      {onOpenFile && writtenFiles.map(path => <button key={path} type="button" className="conversation-file-review" onClick={() => onOpenFile({ kind: 'workspace', path })} title={path}>
        <FileText size={18} aria-hidden="true" /><span><strong>{path.split('/').at(-1)}</strong><small>{path.split('/').slice(0, -1).join('/') || 'Workspace'}</small></span><span className="conversation-file-review-action">Review file<ArrowUpRight size={14} aria-hidden="true" /></span>
      </button>)}
    </div>
    {footer}
  </article>;
}

const TaskConversation = memo(function TaskConversation({ records, connection, taskState, hasTaskBlocker, onReview, onOpenFile, onOpenSubagent, onRetryTask, retryLabel, onOpenBrowser, footer }: {
  records: ServerRecord[];
  connection: Connection;
  taskState?: string;
  hasTaskBlocker?: boolean;
  onReview: (record: ServerRecord) => void;
  onOpenFile?: (selection: WorkspaceSelection) => void;
  onOpenSubagent?: OpenSubagent;
  onRetryTask?: () => void;
  retryLabel?: string;
  onOpenBrowser?: () => void;
  footer?: ReactNode;
}) {
  const firstSeen = useRef(new Map<string, number>());
  const groups = useMemo(() => groupConversation(records, firstSeen.current), [records]);
  const streams = useMemo(() => linkedToolStreams(records), [records]);
  const latestRun = groups.filter(group => group.kind === 'run').at(-1);
  return <>{groups.map(group => group.kind === 'owner'
    ? <article className="message owner" key={`owner:${group.id}`} data-record-id={group.id}>
      <div className="owner-content">
        <div className="message-byline"><span>You</span><time dateTime={group.record.updatedAt}>{new Date(group.record.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div>
        <MessageText record={group.record} onError={connection.setError} />
      </div>
      <span className="message-avatar owner-avatar" aria-hidden="true"><UserRound size={18} /></span>
    </article>
    : <Run key={group.id} group={group} connection={connection} streams={streams} taskState={taskState} hasTaskBlocker={hasTaskBlocker} onReview={onReview} onOpenFile={onOpenFile} onOpenSubagent={onOpenSubagent} onRetryTask={onRetryTask} retryLabel={retryLabel} onOpenBrowser={onOpenBrowser} footer={group === latestRun ? footer : undefined} />)}
    {!latestRun && footer}
  </>;
});

export default TaskConversation;
