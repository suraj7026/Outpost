import { z } from 'zod';
import { TaskInstruction } from '../tasks/tasks.js';

/**
 * Strict allowlist of safe navigation/editing keys permitted for browser actions and human input.
 * Explicitly excludes omnibar/DevTools/browser-chrome shortcuts such as ControlOrMeta+L, F12,
 * Control+Shift+I/J/C, Control+O/S/H/J/U, and Alt+F4.
 */
export const SAFE_BROWSER_KEYS = [
  'Enter',
  'Return',
  'Tab',
  'Shift+Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
  'ControlOrMeta+A',
  'ControlOrMeta+C',
  'ControlOrMeta+V',
  'ControlOrMeta+X',
  'ControlOrMeta+Z',
] as const;

const Coordinate = z.number().min(0).max(1000);
const Delta = z.number().min(-5000).max(5000);
export const HumanInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('click'), x: Coordinate, y: Coordinate,
    button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal('move'), x: Coordinate, y: Coordinate }),
  z.strictObject({ action: z.literal('drag'), fromX: Coordinate, fromY: Coordinate, toX: Coordinate, toY: Coordinate }),
  z.strictObject({ action: z.literal('text'), text: z.string().min(1).max(20000) }),
  z.strictObject({ action: z.literal('key'), key: z.enum(SAFE_BROWSER_KEYS) }),
  z.strictObject({ action: z.literal('scroll'), x: Coordinate, y: Coordinate, deltaX: Delta, deltaY: Delta }),
  z.strictObject({ action: z.literal('navigate'), url: z.url().max(4096) }),
  z.strictObject({ action: z.literal('switch_tab') }),
  z.strictObject({ action: z.literal('close_tab') }),
  z.strictObject({ action: z.literal('new_tab'), url: z.url().max(4096).optional() }),
  z.strictObject({ action: z.literal('back') }),
  z.strictObject({ action: z.literal('forward') }),
  z.strictObject({ action: z.literal('reload') }),
  z.strictObject({ action: z.literal('stop') }),
  z.strictObject({ action: z.literal('dialog'), dialogId: z.uuid(), accept: z.boolean(), text: z.string().max(20000).optional() }),
]);

const base = { requestId: z.uuid(), epoch: z.uuid(), taskId: z.uuid() };
const serverBase = { requestId: z.uuid(), epoch: z.uuid() };
const ViewportWidth = z.number().int().min(480).max(2560);
const ViewportHeight = z.number().int().min(400).max(1600);
const ViewportLayout = z.enum(['vertical', 'fullscreen']);

export const BrowserControlRequest = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('open'), url: z.url().max(4096).optional(), width: ViewportWidth.optional(), height: ViewportHeight.optional(), layout: ViewportLayout.optional() }),
  z.strictObject({ ...base, type: z.literal('close') }),
  z.strictObject({ ...base, type: z.literal('close_others') }),
  z.strictObject({ ...serverBase, type: z.literal('close_all') }),
  z.strictObject({ ...base, type: z.literal('take'), tabId: z.uuid().optional() }),
  z.strictObject({ ...base, type: z.literal('renew'), leaseId: z.uuid() }),
  z.strictObject({ ...base, type: z.literal('release'), leaseId: z.uuid(), resume: z.boolean().optional(), note: z.string().trim().max(2000).optional(), instruction: TaskInstruction.optional() }),
  z.strictObject({ ...base, type: z.literal('resize'), sessionId: z.uuid(), leaseId: z.uuid().optional(), width: ViewportWidth, height: ViewportHeight, layout: ViewportLayout.optional() }),
  z.strictObject({ ...base, type: z.literal('reload'), resume: z.boolean().optional() }),
  z.strictObject({ ...base, type: z.literal('stream_ticket'), sessionId: z.uuid(), tabId: z.uuid().optional() }),
  z.strictObject({ ...base, type: z.literal('input'), leaseId: z.uuid(), sessionId: z.uuid(), tabId: z.uuid(), frameId: z.uuid().optional(), input: HumanInput }),
  z.strictObject({ ...base, type: z.literal('cookies_export'), leaseId: z.uuid() }),
  z.strictObject({ ...base, type: z.literal('cookies_import'), leaseId: z.uuid(), cookies: z.array(z.record(z.string(), z.json())).max(2000) }),
]);
