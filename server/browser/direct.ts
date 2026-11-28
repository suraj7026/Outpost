import { z } from 'zod';
import { BrowserAction, BrowserSessions } from './sessions.js';
import type { Gate } from '../policy/trust.js';
import { registerBuiltin } from '../policy/auto-policy.js';
import type { Artifacts } from '../artifacts/files.js';
import { requireThat, type Data, type Json } from '../core/contracts.js';

const Empty = z.strictObject({});
const Visibility = z.strictObject({ show: z.boolean().optional() });
const Open = Visibility.extend({ url: z.url().max(4096) });
const Act = z.strictObject({ observation: z.number().int().nonnegative(), input: BrowserAction });
const RequestHuman = z.strictObject({ reason: z.string().min(1).max(500) });
const asJson = (value: unknown): Json => z.json().parse(JSON.parse(JSON.stringify(value)));
const asData = (value: unknown): Data => z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(value)));

export function registerDirectBrowser(
  gate: Gate,
  sessions: BrowserSessions,
  artifacts: Artifacts,
  taskId: string,
  onHumanRequested?: (taskId: string, reason: string) => void,
) {
  gate.register('browser.open', {
    version: 1,
    effects: ['unknown'],
    inputSchema: z.toJSONSchema(Open),
    description: 'Open an HTTP(S) URL in the task browser and inspect the page. Defaults to background use. Pass show:true only when the owner asks to open or watch the browser.',
    parse: input => asData(Open.parse(input)),
    target: args => String(args.url),
    execute: async (args, signal) => {
      const { url, show } = Open.parse(args);
      return asJson(await sessions.open(taskId, url, signal, { show: show === true }));
    },
  });
  registerBuiltin(gate, 'browser.observe', {
    version: 1,
    effects: ['browser.read'],
    inputSchema: z.toJSONSchema(Visibility),
    description: 'Inspect the existing page without navigating. When the owner asks to see the browser, pass show:true to reveal the same page or open a blank browser if needed. Use the returned observation for the next browser.act call.',
    parse: input => asData(Visibility.parse(input)),
    target: () => 'Task browser',
    execute: async (args, signal) => {
      const show = Visibility.parse(args).show === true;
      return asJson(await sessions.execute(
        taskId, 'direct', show ? 'Show browser' : 'Observe page', signal, session => sessions.observe(session),
        { show, requireOpen: !show },
      ));
    },
  });
  registerBuiltin(
    gate,
    'browser.act',
    {
      version: 1,
      effects: ['unknown'],
      inputSchema: z.toJSONSchema(Act),
      description: 'Execute ONE human-paced OS browser action using the latest observation, then wait for the page to settle and return the updated screen and clickable elements. Never call browser.act in parallel—always inspect and react one step at a time. Target elements either by clickable ref (e.g. {action:"click",ref:"4"}) or normalized 0..1000 screen coordinates (e.g. {action:"click",x:500,y:320}). Supports click, hover, type, fill, press, scroll, drag, wait, navigate, back, forward, new_tab, switch_tab, close_tab. Use tabId from the latest observation to switch or close a tab.',
      parse: input => asData(Act.parse(input)),
      target: () => 'Task browser',
      execute: async (args, signal) => {
        const input = Act.parse(args);
        return asJson(await sessions.execute(taskId, 'direct', input.input.action, signal, session => sessions.act(session, input.observation, input.input),
          { requireOpen: true }));
      },
      // Scrolling dispatches real wheel events; a page can observe them and act. No browser
      // interaction is certified routine: side effects like payment submits can ride a scroll.
    },
    () => 'unclassified',
  );
  registerBuiltin(gate, 'browser.capture', {
    version: 1,
    effects: ['browser.read', 'workspace.write'],
    inputSchema: z.toJSONSchema(Empty),
    description: 'Save a PNG screenshot of the remote Chrome window as an evidence artifact. Live viewing does not persist screenshots.',
    parse: input => Empty.parse(input),
    target: () => 'Task browser screenshot',
    execute: async (_, signal) =>
      sessions.execute(taskId, 'direct', 'Save screenshot', signal, async session => {
        const artifact = artifacts.publish(taskId, `browser-${Date.now()}.png`, 'image/png', await sessions.capture(session));
        return { artifactIds: [artifact.id] };
      }, { requireOpen: true }),
  });
  registerBuiltin(
    gate,
    'browser.request_human',
    {
      version: 1,
      effects: ['browser.read'],
      inputSchema: z.toJSONSchema(RequestHuman),
      description: 'Pause and ask the owner to take live control of Chrome (for sign-in, 2FA, CAPTCHA, or sensitive confirmation). Do not retry or bypass login/CAPTCHA checks.',
      parse: input => RequestHuman.parse(input),
      target: () => 'Owner browser takeover',
      execute: async args => {
        const { reason } = RequestHuman.parse(args);
        requireThat(sessions.isOpen(taskId), 'browser_not_open');
        sessions.awaitHuman(taskId);
        onHumanRequested?.(taskId, reason);
        return { pausedForHuman: true, reason };
      },
    },
    () => 'routine',
  );
  gate.register('browser.close', {
    version: 1,
    effects: ['browser.write'],
    inputSchema: z.toJSONSchema(Empty),
    description: 'Close the task browser. Temporary task profiles are discarded. The owner can also close the browser from the viewer.',
    parse: input => Empty.parse(input),
    target: () => 'Task browser',
    execute: async () => {
      requireThat(
        !sessions.isHeld(taskId),
        'browser_human_control_active',
        'Cannot close the browser while the owner holds live control.',
      );
      await sessions.stop(taskId);
      return { closed: true };
    },
  });
}
