import { object, text, type ServerRecord } from './types';
import { writtenWorkspacePath } from './workspace/workspace-files';

function excerpt(value: string, limit: number) {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function formatToolCall(record: ServerRecord) {
  const name = excerpt(text(record, 'tool') || text(record, 'name') || 'tool', 100);
  const state = (record.data.interrupted ? 'interrupted' : text(record, 'state') || 'unknown').replaceAll('_', ' ');
  const args = object(record.data.arguments);
  const serialized = Object.keys(args).length ? excerpt(JSON.stringify(args), 800) : '';
  return serialized ? `- \`${name}\` (${state}): \`${serialized}\`` : `- \`${name}\` (${state})`;
}

export function taskHandoff(
  task: ServerRecord,
  records: ServerRecord[],
  options: { includeToolCalls?: boolean } = {},
) {
  const goal = text(task, 'goal');
  const scoped = records.filter(record => !record.deleted && text(record, 'taskId') === task.id);
  const messages = scoped
    .filter(record => record.kind === 'message' && !record.data.streaming && text(record, 'text').trim())
    .filter(record => ['owner', 'assistant'].includes(text(record, 'author')))
    .filter(record => !(text(record, 'author') === 'owner' && (record.data.sequence === 1 || text(record, 'text') === goal)))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .slice(-8)
    .map(record => {
      const author = text(record, 'author') === 'owner' ? 'Owner' : 'Outpost';
      const partial = record.data.interrupted || ['aborted', 'error'].includes(text(record, 'stopReason'));
      const label = partial ? `${author} (partial response)` : author;
      return `### ${label}\n${excerpt(text(record, 'text'), 1600)}`;
    });
  const actions = scoped.filter(record => record.kind === 'action');
  const outstanding = actions.filter(record => ['unknown', 'dispatching', 'pending'].includes(text(record, 'state')));
  const completed = [...new Set(actions.filter(record => text(record, 'state') === 'succeeded').map(record => text(record, 'tool')).filter(Boolean))]
    .slice(-12).map(tool => excerpt(tool, 100));
  const files = [...new Set(scoped.map(writtenWorkspacePath).filter(path => path !== undefined))]
    .slice(-8).map(path => excerpt(path, 180));
  const toolCalls = options.includeToolCalls
    ? [...actions]
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(-40)
      .map(formatToolCall)
    : [];

  return [
    '# Prior Outpost task',
    'Use this as background for the next instruction. Check the current workspace and reconcile any uncertain effects before repeating actions.',
    `## Goal\n${excerpt(goal, 2400)}`,
    `## Last recorded state\n${text(task, 'state').replaceAll('_', ' ')}`,
    completed.length ? `## Tools recorded as successful\n${completed.join(', ')}` : '',
    toolCalls.length ? `## Tool calls\n${toolCalls.join('\n')}` : '',
    files.length ? `## Files written in the previous workspace\n${files.join('\n')}` : '',
    outstanding.length ? `${outstanding.length} action(s) had a pending or uncertain outcome.` : '',
    messages.length ? `## Recent conversation\n\n${messages.join('\n\n')}` : '',
  ].filter(Boolean).join('\n\n');
}
