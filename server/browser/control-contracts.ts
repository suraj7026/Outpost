import { z } from 'zod';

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

export const HumanInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('click'), x: z.number().nonnegative(), y: z.number().nonnegative() }),
  z.strictObject({ action: z.literal('text'), text: z.string().min(1).max(20000) }),
  z.strictObject({ action: z.literal('key'), key: z.enum(SAFE_BROWSER_KEYS) }),
  z.strictObject({ action: z.literal('scroll'), x: z.number().min(-5000).max(5000), y: z.number().min(-5000).max(5000) }),
  z.strictObject({ action: z.literal('navigate'), url: z.url().max(4096) }),
  z.strictObject({ action: z.literal('switch_tab'), tab: z.number().int().nonnegative() }),
]);

const base = { requestId: z.uuid(), epoch: z.uuid(), taskId: z.uuid() };
const serverBase = { requestId: z.uuid(), epoch: z.uuid() };
const ViewportWidth = z.number().int().min(480).max(1920);
const ViewportHeight = z.number().int().min(400).max(1200);

export const BrowserControlRequest = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('open'), url: z.url().max(4096).optional(), width: ViewportWidth.optional(), height: ViewportHeight.optional() }),
  z.strictObject({ ...base, type: z.literal('close') }),
  z.strictObject({ ...base, type: z.literal('close_others') }),
  z.strictObject({ ...serverBase, type: z.literal('close_all') }),
  z.strictObject({ ...base, type: z.literal('take') }),
  z.strictObject({ ...base, type: z.literal('renew'), leaseId: z.uuid() }),
  z.strictObject({ ...base, type: z.literal('release'), leaseId: z.uuid(), resume: z.boolean().optional(), note: z.string().trim().max(2000).optional() }),
  z.strictObject({ ...base, type: z.literal('resize'), width: ViewportWidth, height: ViewportHeight }),
  z.strictObject({ ...base, type: z.literal('reload'), ignoreCache: z.boolean().optional(), resume: z.boolean().optional() }),
  z.strictObject({ ...base, type: z.literal('vnc_ticket') }),
  z.strictObject({ ...base, type: z.literal('input'), leaseId: z.uuid(), frameId: z.uuid(), input: HumanInput }),
  z.strictObject({ ...base, type: z.literal('cookies_export'), leaseId: z.uuid() }),
  z.strictObject({ ...base, type: z.literal('cookies_import'), leaseId: z.uuid(), cookies: z.array(z.record(z.string(), z.json())).max(2000) }),
]);
