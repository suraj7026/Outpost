import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queuedMessages } from '../src/queue-model.ts';
import { controlCommandBlocker, modeChangeActive } from '../src/control-mode.ts';
import type { ServerRecord } from '../src/types.ts';

const rec = (kind: string, id: string, revision: number, data: ServerRecord['data'], deleted?: boolean): ServerRecord => ({
  kind,
  id,
  revision,
  updatedAt: '2026-11-25T16:00:00.000Z',
  data,
  ...(deleted ? { deleted: true } : {}),
});

test('queuedMessages orders by position then createdAt and filters deleted or foreign records', () => {
  const records: ServerRecord[] = [
    rec('queue_item', 'q2', 1, { taskId: 'task-1', text: 'Second', position: 2000, state: 'queued', delivery: 'follow_up', createdAt: '2026-11-25T16:00:02.000Z', modelRef: { providerId: 'anthropic', modelId: 'claude-sonnet-4' } }),
    rec('queue_item', 'q1', 2, { taskId: 'task-1', text: 'First', position: 1000, state: 'queued', delivery: 'follow_up', createdAt: '2026-11-25T16:00:01.000Z' }),
    rec('queue_item', 'q-deleted', 3, { taskId: 'task-1', text: 'Gone', position: 500, state: 'queued', delivery: 'follow_up' }, true),
    rec('queue_item', 'q-other', 1, { taskId: 'task-2', text: 'Other task', position: 100, state: 'queued', delivery: 'follow_up' }),
    rec('message', 'm1', 1, { taskId: 'task-1', author: 'owner', text: 'Chat message' }),
  ];

  const items = queuedMessages(records, 'task-1');
  assert.deepEqual(items.map(item => ({ id: item.id, text: item.text, modelRef: item.modelRef })), [
    { id: 'q1', text: 'First', modelRef: null },
    { id: 'q2', text: 'Second', modelRef: { providerId: 'anthropic', modelId: 'claude-sonnet-4' } },
  ]);
});

test('control-mode guards task.queue.enqueue and task.queue.steer; only steering blocks mode change', () => {
  const task = rec('task', 'task-1', 1, { state: 'paused' });
  const policy = rec('policy', 'task-1', 1, { mode: 'auto' });
  const queued = rec('queue_item', 'q1', 1, { taskId: 'task-1', text: 'Later', position: 1000, state: 'queued' });
  const steering = rec('queue_item', 'q2', 2, { taskId: 'task-1', text: 'Now', position: 2000, state: 'steering' });

  assert.equal(modeChangeActive(task, [queued]), false, 'Normal queued items do not block mode change while paused');
  assert.equal(modeChangeActive(task, [steering]), true, 'In-flight steering blocks mode change until settled');

  // Unsupported server blocks Auto enqueue & steer
  assert.ok(controlCommandBlocker({}, [task, policy, queued], 'task.queue.enqueue', 'task-1', { text: 'Hi' }));
  assert.ok(controlCommandBlocker({}, [task, policy, queued], 'task.queue.steer', 'q1', {}));

  // Supported server allows both
  const supported = { controlModes: ['full_control', 'auto'], autoPolicyVersion: 1 };
  assert.equal(controlCommandBlocker(supported, [task, policy, queued], 'task.queue.enqueue', 'task-1', { text: 'Hi' }), '');
  assert.equal(controlCommandBlocker(supported, [task, policy, queued], 'task.queue.steer', 'q1', {}), '');
});
