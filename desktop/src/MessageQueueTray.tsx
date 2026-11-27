import { ChevronUp, CornerDownRight, Pencil, X } from 'lucide-react';
import { modelDisplayName, type ModelRef } from './agent/types';
import type { QueuedMessage } from './queue-model';

function sameModel(a: ModelRef | null, b: ModelRef | null): boolean {
  if (!a || !b) return true;
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

export default function MessageQueueTray({
  items,
  activeModel,
  taskState,
  editingId,
  disabled,
  steerBlocked,
  onSteer,
  onMoveUp,
  onEdit,
  onRemove,
  onClear,
}: {
  items: QueuedMessage[];
  activeModel: ModelRef | null;
  taskState: string;
  editingId: string | null;
  disabled: boolean;
  steerBlocked: boolean;
  onSteer: (item: QueuedMessage) => void;
  onMoveUp: (item: QueuedMessage) => void;
  onEdit: (item: QueuedMessage) => void;
  onRemove: (item: QueuedMessage) => void;
  onClear: () => void;
}) {
  if (items.length === 0) return null;

  const hasQueued = items.some(item => item.state === 'queued');
  const restarting = items.some(item => item.state === 'steering');
  const subtitle = restarting ? null : taskState === 'paused'
    ? 'Held while paused'
    : ['interrupted', 'failed'].includes(taskState)
      ? 'Held until resumed or steered'
      : 'Sends after current turn';

  return (
    <section className="composer-queue" aria-label="Queued messages">
      <div className="composer-queue-head">
        <div className="composer-queue-meta">
          <strong className="composer-queue-count">{items.length} queued</strong>
          {subtitle && <span className="composer-queue-sub">{subtitle}</span>}
        </div>
        {hasQueued && (
          <button
            type="button"
            className="composer-queue-clear"
            disabled={disabled}
            onClick={onClear}
          >
            Clear
          </button>
        )}
      </div>
      <div className="composer-queue-list" role="list">
        {items.map((item, index) => {
          const isEditing = editingId === item.id;
          const isSteering = item.state === 'steering';
          const showModel = Boolean(item.modelRef && !sameModel(item.modelRef, activeModel));
          const modelLabel = item.modelRef ? modelDisplayName(item.modelRef.modelId) : '';
          const steerTitle = showModel
            ? `Stop current run and restart with ${modelLabel}`
            : taskState === 'paused'
              ? 'Send this queued message now'
              : 'Stop current run and restart with this message';
          return (
            <div
              key={item.id}
              className="composer-queue-row"
              data-editing={isEditing ? 'true' : undefined}
              data-state={item.state}
              role="listitem"
            >
              <div className="composer-queue-main">
                <div className="composer-queue-prompt">
                  <span className="composer-queue-text" title={item.text}>
                    {item.text}
                  </span>
                  {showModel && (
                    <span className="composer-queue-model" title={`${item.modelRef?.providerId}/${item.modelRef?.modelId}`}>
                      · {modelLabel}
                    </span>
                  )}
                  {index > 0 && !isSteering && (
                    <button
                      type="button"
                      className="composer-queue-icon composer-queue-up"
                      aria-label="Move queued message up"
                      title="Move up"
                      disabled={disabled}
                      onClick={() => onMoveUp(item)}
                    >
                      <ChevronUp size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {item.error && (
                  <p className="composer-queue-error" role="alert">
                    {item.error}
                  </p>
                )}
              </div>
              <div className="composer-queue-actions">
                <button
                  type="button"
                  className="composer-queue-steer"
                  aria-label={isSteering ? 'Restarting with this message' : 'Steer with queued message'}
                  title={steerTitle}
                  disabled={disabled || steerBlocked || isSteering}
                  onClick={() => onSteer(item)}
                >
                  {!isSteering && <CornerDownRight size={13} aria-hidden="true" />}
                  <span>{isSteering ? 'Restarting…' : 'Steer'}</span>
                </button>
                {!isSteering && (
                  <button
                    type="button"
                    className="composer-queue-icon"
                    aria-label="Edit queued message"
                    title="Edit"
                    disabled={disabled}
                    onClick={() => onEdit(item)}
                  >
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className="composer-queue-icon composer-queue-remove"
                  aria-label={isSteering ? 'Cancel steering message' : 'Remove queued message'}
                  title={isSteering ? 'Cancel steer' : 'Remove'}
                  disabled={disabled}
                  onClick={() => onRemove(item)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
