import { object, text, type ServerRecord } from './types';
import type { ModelRef } from './agent/types';

export interface QueuedMessage {
  id: string;
  revision: number;
  taskId: string;
  text: string;
  position: number;
  state: 'queued' | 'steering';
  delivery: 'follow_up' | 'steer';
  modelRef: ModelRef | null;
  createdAt: string;
  error: string | null;
}

function parseModelRef(record: ServerRecord): ModelRef | null {
  const value = object(record.data.modelRef);
  const providerId = typeof value.providerId === 'string' ? value.providerId : '';
  const modelId = typeof value.modelId === 'string' ? value.modelId : '';
  return providerId && modelId ? { providerId, modelId } : null;
}

export function queuedMessages(records: ServerRecord[], taskId: string): QueuedMessage[] {
  const items: QueuedMessage[] = [];
  for (const record of records) {
    if (record.kind !== 'queue_item' || record.deleted) continue;
    if (text(record, 'taskId') !== taskId) continue;
    const state = text(record, 'state');
    if (state !== 'queued' && state !== 'steering') continue;
    const body = text(record, 'text');
    if (!body) continue;
    const position = typeof record.data.position === 'number' && Number.isFinite(record.data.position)
      ? record.data.position
      : 0;
    const delivery = text(record, 'delivery') === 'steer' ? 'steer' : 'follow_up';
    const createdAt = text(record, 'createdAt') || record.updatedAt;
    const error = typeof record.data.error === 'string' && record.data.error ? record.data.error : null;
    items.push({
      id: record.id,
      revision: record.revision,
      taskId,
      text: body,
      position,
      state,
      delivery,
      modelRef: parseModelRef(record),
      createdAt,
      error,
    });
  }
  return items.sort((a, b) =>
    a.position - b.position ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id),
  );
}
