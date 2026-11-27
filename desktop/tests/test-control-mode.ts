import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionUnavailable,
  autoUnavailable,
  controlCommandBlocker,
  modeChangeActive,
  policyUnavailable,
  queueItemUnavailable,
  savedControlMode,
  supportsAuto,
  taskModeBlocker,
  taskUnavailable,
} from '../src/control-mode.ts';
import type { ServerRecord } from '../src/types.ts';

const supported = { controlModes: ['full_control', 'auto'], autoPolicyVersion: 1 };
const row = (kind: string, id: string, data: ServerRecord['data']): ServerRecord => ({ kind, id, revision: 4, updatedAt: '', data });
const task = row('task', 'task', { state: 'paused' });
const policy = row('policy', 'task', { mode: 'ask_permission' });
const fullControlPolicy = row('policy', 'task', { mode: 'full_control' });
const action = row('action', 'action', { taskId: 'task', state: 'pending' });
const queueItem = row('queue_item', 'q1', { taskId: 'task', state: 'queued' });

test('only the exact known capability enables Auto; legacy display never mutates a policy', () => {
  for (const runtime of [undefined, null, {}, { controlModes: ['auto'], autoPolicyVersion: 1 }, { controlModes: ['full_control', 'auto', 'ask_permission'], autoPolicyVersion: 1 },
    { controlModes: ['full_control', 'auto'] }, { ...supported, autoPolicyVersion: 0 }, { ...supported, autoPolicyVersion: 2 }, { controlModes: ['auto', 'auto'], autoPolicyVersion: 1 }]) {
    assert.equal(supportsAuto(runtime), false);
    assert.match(taskModeBlocker([policy], 'task', runtime), /needs a compatible server update/);
  }
  assert.equal(supportsAuto(supported), true);
  assert.equal(supportsAuto({ ...supported, controlModes: ['auto', 'full_control'] }), true);
  assert.equal(savedControlMode('ask_permission'), 'auto');
  assert.equal(savedControlMode('auto'), 'auto');
  assert.equal(savedControlMode('full_control'), 'full_control');
  assert.equal(savedControlMode('other'), null);
  assert.equal(policy.data.mode, 'ask_permission');
});

test('taskModeBlocker fails closed when taskId or policy record is missing', () => {
  assert.equal(taskModeBlocker([], 'task', supported), policyUnavailable);
  assert.equal(taskModeBlocker([], 'task', {}), policyUnavailable);
  assert.equal(taskModeBlocker([], 'task', null), policyUnavailable);
  assert.equal(taskModeBlocker([policy], '', supported), policyUnavailable);
  assert.equal(taskModeBlocker([row('policy', 'other-task', { mode: 'full_control' })], 'task', supported), policyUnavailable);
  assert.equal(taskModeBlocker([fullControlPolicy], 'task', {}), '');
  assert.equal(taskModeBlocker([policy], 'task', supported), '');
});

test('every new Auto command is fail closed, while old-server Full control remains supported', () => {
  for (const kind of ['task.create', 'policy.change', 'automation.save', 'recovery.investigate']) {
    for (const mode of ['auto', 'full_control']) {
      const payload = kind === 'automation.save' ? { task: { mode } } : { mode };
      assert.equal(!!controlCommandBlocker({}, [task, policy], kind, 'task', payload), mode === 'auto');
      assert.equal(controlCommandBlocker(supported, [task, policy], kind, 'task', payload), '');
    }
  }
  // Omitted mode fails closed on Auto-incompatible servers, while explicit full_control succeeds.
  assert.equal(controlCommandBlocker({}, [], 'task.create', 'new-task', { goal: 'hi' }), autoUnavailable);
  assert.equal(controlCommandBlocker({}, [], 'recovery.investigate', 'new-task', { model: 'legacy' }), autoUnavailable);
  assert.equal(controlCommandBlocker({}, [], 'automation.save', 'new-auto', { task: { goal: 'hi' } }), autoUnavailable);
  assert.equal(controlCommandBlocker(null, [], 'task.create', 'new-task', { goal: 'hi' }), autoUnavailable);
  assert.equal(controlCommandBlocker({}, [], 'recovery.investigate', 'new-task', { model: 'legacy', mode: 'full_control' }), '');
  // On Auto-capable servers, omitted mode falls back to Auto which is supported.
  assert.equal(controlCommandBlocker(supported, [], 'task.create', 'new-task', { goal: 'hi' }), '');
  assert.equal(controlCommandBlocker(supported, [], 'recovery.investigate', 'new-task', { model: 'legacy' }), '');
  assert.equal(controlCommandBlocker(supported, [], 'automation.save', 'new-auto', { task: { goal: 'hi' } }), '');
  // policy.change always requires explicit mode and existing task record.
  assert.equal(controlCommandBlocker(supported, [task], 'policy.change', 'task', {}), 'Choose Full control or Auto.');
  assert.equal(controlCommandBlocker(supported, [], 'policy.change', 'task', { mode: 'full_control' }), taskUnavailable);
});

test('controlCommandBlocker fails closed when policy, action, or queue_item record is missing', () => {
  // Missing policy record blocks task mutations, dispatch, approval, and queue steer/enqueue.
  for (const kind of ['task.resume', 'task.steer', 'action.propose', 'task.queue.enqueue']) {
    assert.equal(controlCommandBlocker(supported, [task], kind, 'task', {}), policyUnavailable);
    assert.equal(controlCommandBlocker({}, [task], kind, 'task', {}), policyUnavailable);
  }
  // Missing queue_item record blocks task.queue.steer; queue_item without policy or taskId also fails closed.
  assert.equal(controlCommandBlocker(supported, [task, fullControlPolicy], 'task.queue.steer', 'q1', {}), queueItemUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, queueItem], 'task.queue.steer', 'q1', {}), policyUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, fullControlPolicy, row('queue_item', 'q-bad', { state: 'queued' })], 'task.queue.steer', 'q-bad', {}), policyUnavailable);
  // Missing action record blocks action.dispatch and approval.decide(approve); action without policy or taskId also fails closed.
  assert.equal(controlCommandBlocker(supported, [task, fullControlPolicy], 'action.dispatch', 'action', {}), actionUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, fullControlPolicy], 'approval.decide', 'action', { decision: 'approve' }), actionUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, action], 'action.dispatch', 'action', {}), policyUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, action], 'approval.decide', 'action', { decision: 'approve' }), policyUnavailable);
  assert.equal(controlCommandBlocker(supported, [task, fullControlPolicy, row('action', 'a-bad', { state: 'pending' })], 'approval.decide', 'a-bad', { decision: 'approve' }), policyUnavailable);
});

test('cached Auto cannot start or approve work on old servers, but Pause, Cancel and Deny remain available even without policy', () => {
  const records = [task, policy, action, queueItem];
  for (const kind of ['task.resume', 'task.steer', 'action.propose', 'task.queue.enqueue']) assert.ok(controlCommandBlocker({}, records, kind, 'task', {}));
  assert.ok(controlCommandBlocker({}, records, 'task.queue.steer', 'q1', {}));
  assert.ok(controlCommandBlocker({}, records, 'action.dispatch', 'action', {}));
  assert.ok(controlCommandBlocker({}, records, 'approval.decide', 'action', { decision: 'approve' }));
  for (const kind of ['task.pause', 'task.cancel', 'task.queue.cancel', 'task.queue.clear']) {
    assert.equal(controlCommandBlocker({}, records, kind, 'task', {}), '');
    assert.equal(controlCommandBlocker(null, [], kind, 'task', {}), '');
  }
  assert.equal(controlCommandBlocker({}, records, 'approval.decide', 'action', { decision: 'deny' }), '');
  assert.equal(controlCommandBlocker(null, [], 'approval.decide', 'action', { decision: 'deny' }), '');
  assert.equal(controlCommandBlocker(supported, records, 'approval.decide', 'action', { decision: 'approve' }), '');
  assert.equal(controlCommandBlocker(supported, records, 'action.dispatch', 'action', {}), '');
});

test('waiting runs require Pause and active effects must settle before policy changes', () => {
  for (const state of ['queued', 'running', 'reconciling', 'waiting_for_approval', 'waiting_for_login', 'waiting_for_payment_auth', 'waiting_for_human']) {
    const active = row('task', 'task', { state });
    assert.equal(modeChangeActive(active, []), true, state);
    assert.match(controlCommandBlocker(supported, [active], 'policy.change', 'task', { mode: 'auto' }), /Pause/);
  }
  assert.equal(modeChangeActive(task, [action]), false, 'Paused pending approval is no longer an active runtime');
  assert.equal(modeChangeActive(row('task', 'task', { state: 'waiting_for_capacity' }), []), false, 'Capacity wait has not started a runtime');
  assert.equal(modeChangeActive(task, [row('action', 'effect', { taskId: 'task', state: 'dispatching' })]), true);
  assert.equal(modeChangeActive(task, [row('message', 'stream', { taskId: 'task', streaming: true })]), true);
  assert.equal(modeChangeActive(task, [row('action', 'other', { taskId: 'other', state: 'dispatching' })]), false);
});
