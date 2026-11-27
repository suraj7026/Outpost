import { actionLabel, type TaskRunStatus } from './conversation-model';
import type { activitySummary } from './activity-model';
import { object, text, type ServerRecord } from './types';

function unwrapTool(record: ServerRecord): { name: string; args: Record<string, unknown> } {
  const envelope = object(record.data.arguments);
  const stream = record.kind === 'tool_stream';
  if (stream && typeof envelope.tool === 'string') {
    return { name: envelope.tool, args: object(envelope.arguments) };
  }
  return { name: text(record, 'tool') || text(record, 'name'), args: envelope };
}

function extractCommand(args: Record<string, unknown>): string {
  if (typeof args.command === 'string') return args.command;
  if (Array.isArray(args.argv) && args.argv.every((item): item is string => typeof item === 'string')) {
    const argv = args.argv;
    const shell = /^(?:.*\/)?(?:bash|sh|zsh|dash|ksh)$/.test(argv[0] ?? '');
    if (shell && ['-c', '-lc'].includes(argv[1] ?? '') && typeof argv[2] === 'string') return argv[2];
    return argv.join(' ');
  }
  return '';
}

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  return clean.split(/[\\/]/).at(-1) || path;
}

export function formatBrowserAddress(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'Remote Chrome';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, '');
    const firstSegment = parsed.pathname.split('/').filter(Boolean)[0];
    const combined = firstSegment && firstSegment.length <= 16 ? `${host}/${firstSegment}` : host;
    return combined.length > 36 ? `${combined.slice(0, 35)}…` : combined;
  } catch {
    return trimmed.length > 36 ? `${trimmed.slice(0, 35)}…` : trimmed;
  }
}

function friendlySiteName(rawUrl: string): string {
  const address = formatBrowserAddress(rawUrl);
  if (/^google\.[^/]+\/maps/i.test(address) || /^maps\.google\./i.test(address)) return 'Google Maps';
  if (/^google\.[^/]+$/i.test(address)) return 'Google';
  return address;
}

export function plainStepLabel(record: ServerRecord): string {
  const { name, args } = unwrapTool(record);
  const lower = name.toLowerCase();

  if (lower === 'browser.open' || lower === 'browser.navigate') {
    const url = typeof args.url === 'string' ? args.url : '';
    return url ? `Opened ${friendlySiteName(url)}` : 'Opened a webpage';
  }
  if (lower === 'browser.capture' || lower === 'browser.screenshot') return 'Saved a snapshot of the browser';
  if (lower === 'browser.close') return 'Closed the browser';
  if (lower.startsWith('browser.')) {
    const act = typeof args.action === 'string' ? args.action.toLowerCase() : '';
    if (act === 'click') return 'Clicked on the webpage';
    if (act === 'type' || act === 'fill') return 'Typed into the webpage';
    if (act === 'scroll') return 'Scrolled the webpage';
    if (act === 'navigate' && typeof args.url === 'string') return `Opened ${friendlySiteName(args.url)}`;
    return 'Interacted with the webpage';
  }
  if (lower === 'file.read' || lower === 'read') {
    const path = typeof args.path === 'string' ? args.path : '';
    return path ? `Read ${basename(path)}` : 'Read a file';
  }
  if (lower === 'file.write' || lower === 'write') {
    const path = typeof args.path === 'string' ? args.path : '';
    return path ? `Saved ${basename(path)}` : 'Saved a file';
  }
  if (lower.includes('web_search') || lower === 'web.search') return 'Searched the web';
  if (lower.includes('web_fetch') || lower === 'web.fetch' || lower === 'fetch') {
    const url = typeof args.url === 'string' ? args.url : '';
    return url ? `Read ${friendlySiteName(url)}` : 'Read webpage details';
  }
  if (lower === 'host.execute' || lower === 'command.run' || lower === 'bash' || lower === 'shell') {
    const cmd = extractCommand(args).trim();
    if (/^\s*sleep\b/i.test(cmd)) return 'Waited for page or process to respond';
    if (/\/proc\/|127\.0\.0\.1|localhost|json\/list|\bpgrep\b|\bps\s/i.test(cmd)) return 'Checked browser connection';
    if (/\b(curl|wget)\b/i.test(cmd)) return 'Checked a web service';
    if (/\bgit\b/i.test(cmd)) return 'Checked project changes';
    if (/\b(npm|pnpm|yarn|pytest|cargo|vitest|jest)\b/i.test(cmd)) return 'Ran a project check';
    if (/^\s*(pwd|ls|find|cat|head|tail|stat|mkdir|cp|mv)\b/i.test(cmd)) return 'Checked workspace files';
    return 'Ran a background check';
  }

  const fallback = actionLabel(record);
  if (/^\s*\{.*"kind"\s*:/.test(fallback)) return 'Completed a background step';
  return fallback;
}

function recordTimedOut(record: ServerRecord): boolean {
  const result = object(record.data.result);
  const blob = [result.error, result.detail, result.stderr, record.data.output]
    .filter((item): item is string => typeof item === 'string')
    .join(' ');
  return /timed?\s*out|timeout/i.test(blob);
}

export function plainGroupHeadline(
  records: ServerRecord[],
  summary: ReturnType<typeof activitySummary>,
): { title: string; meta: string } {
  const total = records.length;
  const timedOut = records.some(recordTimedOut);

  const tools = records.map(record => unwrapTool(record));
  const browserSite = tools
    .map(({ name, args }) => (name.startsWith('browser.') && typeof args.url === 'string' ? friendlySiteName(args.url) : ''))
    .find(Boolean);
  const hasBrowser = tools.some(({ name, args }) =>
    name.startsWith('browser.') || /127\.0\.0\.1|json\/list|chrome/i.test(extractCommand(args)),
  );
  const hasFiles = tools.some(({ name }) => name.startsWith('file.') || name === 'write' || name === 'read');
  const hasSearch = tools.some(({ name }) => /web_search|web\.search|web_fetch|web\.fetch|fetch/i.test(name));
  const incompleteProgress = `${summary.completed} of ${total} actions complete`;

  if (summary.attention && summary.label === 'Waiting for approval') {
    return { title: 'Waiting for approval', meta: incompleteProgress };
  }
  if (summary.active) {
    const title = browserSite ? `Working in ${browserSite}` : hasBrowser ? 'Working in the browser' : 'Working';
    return { title, meta: incompleteProgress };
  }
  if (summary.attention) {
    const title = browserSite
      ? `Tried opening ${browserSite}`
      : hasBrowser
        ? 'Tried using the browser'
        : timedOut
          ? 'A step timed out'
          : 'Needs attention';
    return { title, meta: incompleteProgress };
  }
  if (summary.complete) {
    const topic = browserSite
      ? `Checked ${browserSite}`
      : hasBrowser
        ? 'Used the browser'
        : hasSearch
          ? 'Looked up information'
          : hasFiles
            ? 'Checked workspace files'
            : '';
    return {
      title: `${summary.completed} ${summary.completed === 1 ? 'action' : 'actions'} completed`,
      meta: topic,
    };
  }
  return { title: 'Background steps', meta: incompleteProgress };
}

export function isRawActionJson(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return false;
  return /"kind"\s*:\s*"(action|tool_stream|message|browser|task)"/.test(trimmed);
}

export interface FriendlyNotice {
  kind: 'takeover' | 'issue' | 'active';
  title: string;
  badge: string;
  body: string;
  technical?: string;
}

export function friendlyErrorCopy(rawError: string): FriendlyNotice {
  const trimmed = rawError.trim();
  if (!trimmed || /^provider_request_failed$/i.test(trimmed)) {
    return {
      kind: 'issue',
      title: 'The AI service didn’t respond in time',
      badge: 'Paused',
      body: 'The request timed out before finishing. You can retry right from here to pick up where Outpost left off.',
      technical: trimmed || undefined,
    };
  }
  if (/pi_already_running|still finishing on the worker|previous run is still/i.test(trimmed)) {
    return {
      kind: 'active',
      title: 'Outpost is still finishing the previous step',
      badge: 'Running',
      body: 'A run is still active or wrapping up on the server. Outpost will continue automatically once it settles.',
      technical: trimmed,
    };
  }
  if (/worker_needs_attention|native_work_needs_attention/i.test(trimmed)) {
    return {
      kind: 'issue',
      title: 'Waiting for background work to finish',
      badge: 'Checking',
      body: 'Background work from the previous step is still cleaning up on the server. Wait a moment and try again.',
      technical: trimmed,
    };
  }
  if (/browser_control_held|takeover/i.test(trimmed)) {
    return {
      kind: 'takeover',
      title: 'You’re in control of Chrome',
      badge: 'Live',
      body: 'Outpost is paused while you click, type, or sign in. Hand control back whenever you’re ready to continue.',
    };
  }
  if (/SIGTRAP|aw,\s*snap|tab crash|browser.*crash/i.test(trimmed)) {
    return {
      kind: 'issue',
      title: 'The browser tab stopped responding',
      badge: 'Paused',
      body: 'Chrome ran into a problem on that page. Reloading or retrying usually clears it up right away.',
      technical: trimmed,
    };
  }
  if (/\btime\s*out\b|\btimed\s*out\b|\bdeadline exceeded\b/i.test(trimmed)) {
    return {
      kind: 'issue',
      title: 'A step took too long, so I paused',
      badge: 'Paused',
      body: 'Outpost stopped waiting so it wouldn’t get stuck. Try again, or open the browser to check the page yourself.',
      technical: trimmed,
    };
  }
  // If error looks like snake_case / technical code, wrap gently
  const looksTechnical = /^[a-z0-9_.:-]+$/i.test(trimmed) || trimmed.includes('inspect evidence');
  return {
    kind: 'issue',
    title: 'Outpost paused after an issue',
    badge: 'Paused',
    body: looksTechnical
      ? 'Something interrupted this step before it could finish. You can try again below.'
      : trimmed,
    technical: looksTechnical ? trimmed : undefined,
  };
}

export function isBrowserControlBlocker(blocker: string): boolean {
  const trimmed = blocker.trim();
  if (!trimmed) return false;
  return /browser takeover requested|return control.*resume|browser_control_held|you have control of the browser|browser control returned/i.test(trimmed);
}

export function friendlyBlocker(blocker: string): FriendlyNotice | null {
  const trimmed = blocker.trim();
  if (!trimmed) return null;
  if (/browser control returned/i.test(trimmed)) return null;
  if (/browser takeover requested|return control.*resume|browser_control_held|you have control of the browser/i.test(trimmed)) {
    return {
      kind: 'takeover',
      title: 'You’re in control of Chrome',
      badge: 'Live',
      body: 'Outpost is paused while you click, type, or sign in. Hand control back whenever you’re ready to continue.',
    };
  }
  return friendlyErrorCopy(trimmed);
}

export function friendlyRunStatusLabel(status: TaskRunStatus, taskState?: string): string {
  const running = ['running', 'queued', 'reconciling'].includes(taskState ?? '');
  switch (status.label) {
    case 'Action outcome unknown':
      return running ? 'Running · check earlier step' : 'Needs a quick check';
    case 'Waiting for human':
      return 'Waiting for you';
    case 'Interrupted':
      return running ? 'Resuming…' : 'Paused';
    case 'Response failed':
    case 'Action failed':
    case 'Tool attempt failed':
      return running ? 'Retrying after issue…' : 'Paused · Issue found';
    case 'Reconciling':
      return 'Checking status…';
    default:
      return status.label;
  }
}
