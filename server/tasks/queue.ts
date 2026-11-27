import { z } from 'zod';
import { id, now, requireThat } from '../core/contracts.js';
import type { RecordValue } from '../core/contracts.js';
import { Ledger } from '../core/ledger.js';
import { ModelRef } from '../pi-management/contracts.js';
import type { Task } from './tasks.js';

export const MAX_QUEUED_PER_TASK = 50;
export const POSITION_STEP = 1000;

export const QueueItemState = z.enum(['queued', 'steering']);
export type QueueItemState = z.infer<typeof QueueItemState>;

export const QueueDelivery = z.enum(['follow_up', 'steer']);
export type QueueDelivery = z.infer<typeof QueueDelivery>;

export interface QueueItem {
  taskId: string;
  text: string;
  modelRef?: ModelRef;
  position: number;
  state: QueueItemState;
  delivery: QueueDelivery;
  createdAt: string;
  error?: string | null;
}

export const QueueText = z.string().trim().min(1).max(20000);

export const QueueEnqueueInput = z.strictObject({
  text: QueueText,
  modelRef: ModelRef.optional(),
  delivery: QueueDelivery.optional(),
});

export const QueueUpdateInput = z.strictObject({
  text: QueueText.optional(),
  modelRef: ModelRef.nullable().optional(),
}).refine(value => value.text !== undefined || value.modelRef !== undefined, 'At least one field must be updated');

export const QueueMoveInput = z.strictObject({
  direction: z.enum(['up', 'down']),
});

const terminal = new Set(['cancelled', 'completed']);

function sortQueueItems(items: RecordValue<QueueItem>[]): RecordValue<QueueItem>[] {
  return [...items].sort((a, b) =>
    a.data.position - b.data.position ||
    a.data.createdAt.localeCompare(b.data.createdAt) ||
    a.id.localeCompare(b.id),
  );
}

export class TaskQueue {
  constructor(readonly db: Ledger) {}

  list(taskId: string): RecordValue<QueueItem>[] {
    return sortQueueItems(
      this.db.list<QueueItem>('queue_item').filter(item => item.data.taskId === taskId),
    );
  }

  listAllQueued(): RecordValue<QueueItem>[] {
    return sortQueueItems(
      this.db.list<QueueItem>('queue_item').filter(item => item.data.state === 'queued'),
    );
  }

  enqueue(taskId: string, rawText: string, selection?: ModelRef): RecordValue<QueueItem> {
    const text = QueueText.parse(rawText);
    const modelRef = selection ? ModelRef.parse(selection) : undefined;
    return this.db.transaction(() => {
      const task = this.db.need<Task>('task', taskId);
      requireThat(!terminal.has(task.data.state), 'terminal_task');
      const existing = this.list(taskId);
      requireThat(existing.length < MAX_QUEUED_PER_TASK, 'queue_full');
      const maxPosition = existing.reduce((max, item) => Math.max(max, item.data.position), 0);
      const itemId = id();
      const data: QueueItem = {
        taskId,
        text,
        ...(modelRef ? { modelRef } : {}),
        position: maxPosition + POSITION_STEP,
        state: 'queued',
        delivery: 'follow_up',
        createdAt: now(),
      };
      return this.db.put<QueueItem>('queue_item', itemId, 0, data, 'queue_item.enqueued');
    });
  }

  update(queueItemId: string, expectedRevision: number, input: unknown): RecordValue<QueueItem> {
    const patch = QueueUpdateInput.parse(input);
    return this.db.transaction(() => {
      const item = this.db.need<QueueItem>('queue_item', queueItemId);
      requireThat(item.data.state === 'queued', 'queue_item_not_editable');
      const task = this.db.need<Task>('task', item.data.taskId);
      requireThat(!terminal.has(task.data.state), 'terminal_task');
      const next: QueueItem = {
        taskId: item.data.taskId,
        text: patch.text ?? item.data.text,
        position: item.data.position,
        state: item.data.state,
        delivery: item.data.delivery,
        createdAt: item.data.createdAt,
        ...(item.data.error !== undefined ? { error: item.data.error } : {}),
      };
      if (patch.modelRef === undefined) {
        if (item.data.modelRef) next.modelRef = item.data.modelRef;
      } else if (patch.modelRef !== null) {
        next.modelRef = patch.modelRef;
      }
      return this.db.put<QueueItem>('queue_item', queueItemId, expectedRevision, next, 'queue_item.updated');
    });
  }

  move(queueItemId: string, expectedRevision: number, input: unknown): RecordValue<QueueItem> {
    const { direction } = QueueMoveInput.parse(input);
    return this.db.transaction(() => {
      const target = this.db.need<QueueItem>('queue_item', queueItemId);
      requireThat(target.revision === expectedRevision, 'stale_revision');
      requireThat(target.data.state === 'queued', 'queue_item_not_movable');
      const task = this.db.need<Task>('task', target.data.taskId);
      requireThat(!terminal.has(task.data.state), 'terminal_task');

      const queued = this.list(target.data.taskId).filter(item => item.data.state === 'queued');
      const index = queued.findIndex(item => item.id === queueItemId);
      if (index === -1) return target;
      const swapIndex = direction === 'up' ? index - 1 : index + 1;
      if (swapIndex < 0 || swapIndex >= queued.length) return target;

      // Fast path: move only the target item strictly past its neighbor so a single-record
      // optimistic merge already reflects the new order with no position tie.
      if (direction === 'up') {
        const before = queued[swapIndex]!;
        const beforePrev = swapIndex > 0 ? queued[swapIndex - 1] : undefined;
        const gap = beforePrev ? before.data.position - beforePrev.data.position : POSITION_STEP * 2;
        if (!beforePrev) {
          return this.db.put<QueueItem>(
            'queue_item',
            target.id,
            target.revision,
            { ...target.data, position: before.data.position - POSITION_STEP },
            'queue_item.reordered',
          );
        }
        if (gap > 1) {
          const nextPos = beforePrev.data.position + Math.floor(gap / 2);
          return this.db.put<QueueItem>(
            'queue_item',
            target.id,
            target.revision,
            { ...target.data, position: nextPos },
            'queue_item.reordered',
          );
        }
      } else {
        const after = queued[swapIndex]!;
        const afterNext = swapIndex + 1 < queued.length ? queued[swapIndex + 1] : undefined;
        const gap = afterNext ? afterNext.data.position - after.data.position : POSITION_STEP * 2;
        if (!afterNext) {
          return this.db.put<QueueItem>(
            'queue_item',
            target.id,
            target.revision,
            { ...target.data, position: after.data.position + POSITION_STEP },
            'queue_item.reordered',
          );
        }
        if (gap > 1) {
          const nextPos = after.data.position + Math.floor(gap / 2);
          return this.db.put<QueueItem>(
            'queue_item',
            target.id,
            target.revision,
            { ...target.data, position: nextPos },
            'queue_item.reordered',
          );
        }
      }

      // Dense gap fallback: rebalance every queued item in order with wide integer spacing.
      const reordered = [...queued];
      const [moved] = reordered.splice(index, 1);
      if (moved) reordered.splice(swapIndex, 0, moved);
      let updatedTarget = target;
      reordered.forEach((item, order) => {
        const nextPos = (order + 1) * POSITION_STEP;
        if (item.data.position !== nextPos || item.id === target.id) {
          const saved = this.db.put<QueueItem>(
            'queue_item',
            item.id,
            item.revision,
            { ...item.data, position: nextPos },
            'queue_item.reordered',
          );
          if (item.id === target.id) updatedTarget = saved;
        }
      });
      return updatedTarget;
    });
  }

  cancel(queueItemId: string, expectedRevision: number) {
    return this.db.transaction(() => {
      const item = this.db.need<QueueItem>('queue_item', queueItemId);
      requireThat(item.data.state === 'queued' || item.data.state === 'steering', 'queue_item_not_cancellable');
      if (item.data.state === 'steering') {
        this.db.db.prepare(
          "UPDATE outbox SET state='done' WHERE topic='queue.steer' AND state='pending' AND json_extract(payload,'$.queueItemId')=?",
        ).run(queueItemId);
      }
      return this.db.delete('queue_item', queueItemId, expectedRevision, 'queue_item.cancelled');
    });
  }

  clear(taskId: string) {
    return this.db.transaction(() => {
      this.db.need<Task>('task', taskId);
      const items = this.list(taskId).filter(item => item.data.state === 'queued');
      return items.map(item => this.db.delete('queue_item', item.id, item.revision, 'queue_item.cancelled'));
    });
  }

  clearAllForTask(taskId: string) {
    return this.db.transaction(() => {
      const items = this.list(taskId);
      for (const item of items) {
        this.db.delete('queue_item', item.id, item.revision, 'queue_item.cancelled');
      }
      this.db.db.prepare(
        "UPDATE outbox SET state='done' WHERE topic='queue.steer' AND state='pending' AND json_extract(payload,'$.taskId')=?",
      ).run(taskId);
      return items.length;
    });
  }

  markSteering(queueItemId: string, expectedRevision: number): RecordValue<QueueItem> {
    return this.db.transaction(() => {
      const item = this.db.need<QueueItem>('queue_item', queueItemId);
      requireThat(item.data.state === 'queued', 'queue_item_not_steerable');
      const task = this.db.need<Task>('task', item.data.taskId);
      requireThat(!terminal.has(task.data.state), 'terminal_task');
      // Only one item per task can be steering at a time; requeue any earlier steering item so the latest steer wins.
      for (const existing of this.list(item.data.taskId)) {
        if (existing.id !== queueItemId && existing.data.state === 'steering') {
          this.db.put<QueueItem>(
            'queue_item',
            existing.id,
            existing.revision,
            { ...existing.data, state: 'queued', delivery: 'follow_up' },
            'queue_item.requeued',
          );
          this.db.db.prepare(
            "UPDATE outbox SET state='done' WHERE topic='queue.steer' AND state='pending' AND json_extract(payload,'$.queueItemId')=?",
          ).run(existing.id);
        }
      }
      const updated = this.db.put<QueueItem>(
        'queue_item',
        queueItemId,
        expectedRevision,
        { ...item.data, state: 'steering', delivery: 'steer', error: null },
        'queue_item.steering',
      );
      this.db.enqueue('queue.steer', { taskId: item.data.taskId, queueItemId, revision: updated.revision });
      return updated;
    });
  }

  revertSteering(queueItemId: string, error?: string | null) {
    return this.db.transaction(() => {
      const item = this.db.get<QueueItem>('queue_item', queueItemId);
      if (!item || item.data.state !== 'steering') return undefined;
      return this.db.put<QueueItem>(
        'queue_item',
        item.id,
        item.revision,
        { ...item.data, state: 'queued', delivery: 'follow_up', ...(error !== undefined ? { error } : {}) },
        'queue_item.requeued',
      );
    });
  }

  resetSteering(taskId?: string) {
    return this.db.transaction(() => {
      const items = this.db.list<QueueItem>('queue_item').filter(
        item => item.data.state === 'steering' && (taskId === undefined || item.data.taskId === taskId),
      );
      for (const item of items) {
        this.db.put<QueueItem>(
          'queue_item',
          item.id,
          item.revision,
          { ...item.data, state: 'queued', delivery: 'follow_up' },
          'queue_item.recovered',
        );
        this.db.db.prepare(
          "UPDATE outbox SET state='done' WHERE topic='queue.steer' AND state='pending' AND json_extract(payload,'$.queueItemId')=?",
        ).run(item.id);
      }
      return items.length;
    });
  }

  dispatch(
    queueItemId: string,
    options: {
      delivery: QueueDelivery;
      setTaskRunning: boolean;
      resolveNotices?: () => void;
    },
  ) {
    return this.db.transaction(() => {
      const item = this.db.get<QueueItem>('queue_item', queueItemId);
      if (!item) return null;
      const task = this.db.get<Task>('task', item.data.taskId);
      if (!task || terminal.has(task.data.state)) {
        this.db.delete('queue_item', item.id, item.revision, 'queue_item.cancelled');
        return null;
      }
      const wasPaused = task.data.state === 'paused';
      const modelRef = item.data.modelRef ?? (task.data.provider && task.data.model
        ? { providerId: task.data.provider, modelId: task.data.model }
        : undefined);
      const sequence = task.data.instructionSequence + 1;
      const updatedTask = this.db.put<Task>(
        'task',
        task.id,
        task.revision,
        {
          ...task.data,
          instructionSequence: sequence,
          ...(modelRef ? { provider: modelRef.providerId, model: modelRef.modelId } : {}),
          ...(options.setTaskRunning ? { state: 'running', blocker: null } : {}),
        },
        options.delivery === 'steer' ? 'task.steered' : 'task.follow_up',
      );
      options.resolveNotices?.();
      const message = this.db.put(
        'message',
        id(),
        0,
        {
          taskId: task.id,
          author: 'owner',
          text: item.data.text,
          sequence,
          delivery: options.delivery,
          queueItemId: item.id,
          ...(modelRef ? { modelRef } : {}),
        },
        'instruction.accepted',
      );
      this.db.delete('queue_item', item.id, item.revision, 'queue_item.dispatched');
      return {
        task: updatedTask,
        message,
        item: item.data,
        modelRef,
        wasPaused,
      };
    });
  }
}
