# Tier 0 — Spec 05: Make Desktop Control-Mode Authorization Gate Fail Closed (S-11)

- **Tier / Priority:** Tier 0 — P0 (Stop-Ship Security)
- **Category:** Security (Authorization Gate Fail-Open Bypass)
- **Findings Covered:** S-11
- **Affected Files:**
  - `desktop/src/control-mode.ts` (lines 22–68)
  - `desktop/src/ActionReviewDialog.tsx` (line 33)
  - `desktop/src/TaskAction.tsx` (line 16)
  - `desktop/src/useConnection.ts` (lines 307–313)

---

## 1. How the Current Code Works & Why It Is a Critical Security Risk

**Current code:**
In `desktop/src/control-mode.ts:27-30, 45-68`:
```ts
export function taskModeBlocker(
  records: ServerRecord[],
  taskId: string,
  runtime: ControlCapabilities | null | undefined,
): string {
  const policy = records.find(row => row.kind === 'policy' && row.id === taskId);
  return policy ? modeBlocker(policy.data.mode, runtime) : '';
}

// Defense in depth for every desktop command path, including cached task policies.
// Pause/cancel/deny remain available when a server cannot honor Auto.
export function controlCommandBlocker(
  runtime: ControlCapabilities | null | undefined,
  records: ServerRecord[],
  kind: string,
  id: string,
  payload: Record<string, Json>,
): string {
  if (['task.create', 'policy.change', 'recovery.investigate', 'automation.save'].includes(kind)) {
    const mode = kind === 'automation.save' ? object(payload.task).mode : payload.mode;
    if (mode !== undefined) {
      if (mode !== 'auto' && mode !== 'full_control') return 'Choose Full control or Auto.';
      const blocked = modeBlocker(mode, runtime);
      if (blocked) return blocked;
    }
    if (kind === 'policy.change') {
      const task = records.find(row => row.kind === 'task' && row.id === id);
      if (task && modeChangeActive(task, records)) return pauseToChangeMode;
    }
  }
  if (['task.steer', 'task.resume', 'action.propose', 'task.queue.enqueue'].includes(kind))
    return taskModeBlocker(records, id, runtime);
  if (kind === 'task.queue.steer') {
    const item = records.find(row => row.kind === 'queue_item' && row.id === id);
    if (item) return taskModeBlocker(records, text(item, 'taskId'), runtime);
  }
  if (kind === 'action.dispatch' || (kind === 'approval.decide' && payload.decision === 'approve')) {
    const action = records.find(row => row.kind === 'action' && row.id === id);
    if (action) return taskModeBlocker(records, text(action, 'taskId'), runtime);
  }
  return '';
}
```
Notice the direct contradiction with `desktop/src/TaskView.tsx:121`, which explicitly fails closed when `policy` is absent:
```ts
const policyBlocker = mode ? modeBlocker(mode, connection.runtime) : 'Task policy is unavailable. Refresh before continuing.';
```

**Why this is a critical security risk:**
The desktop client enforces `controlCommandBlocker` inside `useConnection.ts:307-313` as the central defense-in-depth gate preventing users from approving, dispatching, steering, or resuming Auto-mode work on an older/unverified server that cannot enforce the Auto safety policy (`!supportsAuto(runtime)`).

Currently, **four separate code paths fail open** (return `''`, permitting the command):
1. **Missing `policy` record (`line 29`):** If a task's `policy` record is absent from `connection.records` (due to out-of-order SSE delivery, partial snapshot, or legacy/corrupt server state), `taskModeBlocker()` returns `''` — silently permitting `approval.decide(approve)`, `action.dispatch`, `task.resume`, `task.steer`, `task.queue.enqueue`, and `task.queue.steer` in `ActionReviewDialog.tsx:33`, `TaskAction.tsx:16`, and `useConnection.ts:310`.
2. **Missing `action` record (`lines 63–66`):** If `records.find(row => row.kind === 'action' && row.id === id)` returns `undefined`, `controlCommandBlocker` falls through to `return ''`, allowing `approval.decide(approve)` or `action.dispatch` to bypass the control-mode gate entirely.
3. **Missing `queue_item` record (`lines 59–62`):** If the `queue_item` record cannot be resolved, `task.queue.steer` falls through to `return ''`.
4. **Omitted `payload.mode` on creation/save (`lines 46–52`):** If `task.create`, `policy.change`, `recovery.investigate`, or `automation.save` omits `mode` (relying on the server's `defaultTaskMode`, which is now `'auto'`), `if (mode !== undefined)` skips validation altogether — allowing creation of an Auto task on a server where `!supportsAuto(runtime)`.

---

## 2. What Needs to Be Tightened (Exact Implementation Specification)

1. **Fail closed in `taskModeBlocker()` (`desktop/src/control-mode.ts:27-30`):**
   ```ts
   export const policyUnavailable = 'Task policy is unavailable. Refresh before continuing.';

   export function taskModeBlocker(
     records: ServerRecord[],
     taskId: string,
     runtime: ControlCapabilities | null | undefined,
   ): string {
     if (!taskId) return policyUnavailable;
     const policy = records.find(row => row.kind === 'policy' && row.id === taskId);
     return policy ? modeBlocker(policy.data.mode, runtime) : policyUnavailable;
   }
   ```
2. **Fail closed on missing target records in `controlCommandBlocker()` (`desktop/src/control-mode.ts:45-68`):**
   - For `task.queue.steer`: if `!item`, return `'Queued message is unavailable. Refresh before continuing.'`.
   - For `action.dispatch` and `approval.decide` (`payload.decision === 'approve'`): if `!action`, return `'Action record is unavailable. Refresh before continuing.'`.
   - For `policy.change`: if `mode === undefined`, return `'Choose Full control or Auto.'`; if `!task`, return `'Task record is unavailable. Refresh before continuing.'`.
   - For `task.create`, `recovery.investigate`, and `automation.save`: when `mode === undefined`, validate the effective fallback mode (or if `!supportsAuto(runtime)` and `mode === undefined`, return `autoUnavailable` unless an explicit supported mode was chosen — never pass an implicit mode blindly to an unverified server).
3. **Verify `pause` / `cancel` / `deny` stay unblocked:**
   - Ensure `task.pause`, `task.cancel`, `task.queue.cancel`, `task.queue.clear`, and `approval.decide` with `decision === 'deny'` remain allowed even when `policy` or `runtime` is unavailable, so users can always stop work safely.

---

## 3. Verification & Acceptance Criteria

- [ ] Unit tests in `desktop/tests/` (covering `control-mode.ts`) verify:
  - `taskModeBlocker([], taskId, runtime)` returns a non-empty blocker string (fails closed).
  - `controlCommandBlocker` blocks `approval.decide(approve)`, `action.dispatch`, `task.resume`, `task.steer`, `task.queue.enqueue`, and `task.queue.steer` when the `policy`, `action`, or `queue_item` record is missing.
  - `controlCommandBlocker` blocks `task.create` / `automation.save` / `recovery.investigate` when `mode` is omitted on an Auto-incompatible server (`!supportsAuto(runtime)`).
  - `task.pause`, `task.cancel`, and `approval.decide(deny)` remain unblocked even with missing `policy`.
- [ ] `npm --prefix desktop run build` and control-mode tests pass.
