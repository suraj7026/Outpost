import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { openInitialTestChat } from '../chat-test-navigation.mjs';

const root = resolve('desktop/dist');
assert.ok(existsSync(resolve(root, 'index.html')), 'Build desktop/dist before running test-redesign-ux.mjs');

const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
};

const server = createServer((request, response) => {
  const file = resolve(root, new URL(request.url, 'http://local').pathname.slice(1) || 'index.html');
  if (!file.startsWith(root + '/') || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('content-type', mime[extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
let checks = 0;
const check = (value, label) => { assert.ok(value, label); checks++; };

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.addInitScript(() => {
    const row = (kind, id, second, data) => ({
      kind,
      id,
      revision: 1,
      updatedAt: new Date(Date.parse('2026-11-25T14:20:00Z') + second * 1000).toISOString(),
      data: { taskId: 'maps-task', ...data },
    });
    const records = [
      row('task', 'maps-task', 0, {
        goal: 'show me the best way to get to salem on maps from hyderabad',
        profile: 'browser',
        state: 'paused',
        blocker: 'Browser takeover requested. Return control, then explicitly resume Pi.',
      }),
      row('policy', 'maps-task', 0, { mode: 'full_control' }),
      row('browser', 'maps-task', 1, {
        state: 'idle',
        mode: 'human',
        engine: 'chromium-headless',
        url: 'https://www.google.com/maps/dir/Chennai,+Tamil+Nadu/Vellore,+Tamil+Nadu/Salem,+Tamil+Nadu/',
      }),
      row('browser_control', 'maps-task', 1, {
        leaseId: 'lease-1',
        holder: 'mac-1',
        state: 'human',
        expiresAt: Date.now() + 180_000,
      }),
      row('message', 'owner-1', 2, { author: 'owner', text: 'show me the best way to get to salem on maps from hyderabad' }),
      row('message', 'raw-json-msg', 3, { author: 'assistant', text: '{"kind":"action","id":"54c6c1c8-b795-4a30-9f75-319a25c4f"}' }),
      row('action', 'cmd-1', 4, { tool: 'host.execute', state: 'succeeded', arguments: { command: 'PID=2087777; ls -l /proc/$PID/fd 2>/dev/null | head -3' }, result: { exitCode: 0 } }),
      row('action', 'cmd-2', 5, { tool: 'command.run', state: 'succeeded', arguments: { argv: ['bash', '-lc', 'timeout 6 curl -s -m 5 http://127.0.0.1:37635/json/list'] }, result: { exitCode: 0 } }),
      row('action', 'cmd-3', 6, { tool: 'command.run', state: 'unknown', arguments: { argv: ['bash', '-c', 'sleep 25; echo done'] }, result: { error: 'Execution interrupted or failed; inspect evidence before retrying', detail: 'timed out in 10.0s' } }),
      row('message', 'err-msg', 7, { author: 'assistant', text: '', error: 'provider_request_failed', interrupted: true }),
      row('artifact', 'shot-1', 8, { name: 'browser-1795616698085.png', mime: 'image/png', hash: 'h1', size: 1200 }),
      // Second chat with a stale takeover blocker and released control: takeover card must NOT appear unnecessarily
      {
        kind: 'task',
        id: 'stale-task',
        revision: 1,
        updatedAt: '2026-11-25T14:10:00Z',
        data: {
          taskId: 'stale-task',
          goal: 'old browser task with stale blocker',
          profile: 'browser',
          state: 'paused',
          blocker: 'Browser takeover requested. Return control, then explicitly resume Pi.',
        },
      },
      { kind: 'policy', id: 'stale-task', revision: 1, updatedAt: '2026-11-25T14:10:00Z', data: { taskId: 'stale-task', mode: 'full_control' } },
      { kind: 'browser', id: 'stale-task', revision: 1, updatedAt: '2026-11-25T14:10:01Z', data: { taskId: 'stale-task', state: 'closed', mode: 'direct', engine: 'chrome-x11' } },
      { kind: 'browser_control', id: 'stale-task', revision: 1, updatedAt: '2026-11-25T14:10:02Z', data: { taskId: 'stale-task', leaseId: 'old-lease', holder: 'mac-1', state: 'released', expiresAt: 0 } },
      { kind: 'message', id: 'stale-owner', revision: 1, updatedAt: '2026-11-25T14:10:03Z', data: { taskId: 'stale-task', author: 'owner', text: 'old browser task with stale blocker' } },
    ];

    window.__sentCommands = [];
    window.__browserRequests = [];
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => 1,
      unregisterCallback() {},
      async invoke(command, args = {}) {
        if (command === 'environment_list') {
          return { registry: { version: 1, legacyMutationsRetired: false, selectedEnvironmentId: null, environments: {} }, legacy: { endpoint: null, pending: false } };
        }
        if (command === 'automatic_updates_status') return { enabled: false, targets: [], activeEnvironmentId: null, servers: [] };
        if (['disconnect', 'set_sidebar_window_controls', 'set_window_blur', 'update_sidebar'].includes(command) || command.startsWith('plugin:')) return;
        if (command === 'sidebar_pointer_inside') return Boolean(window.__sidebarPointerInside);
        if (command === 'connection_info') return { endpoint: 'Synthetic transport', deviceId: 'mac-1', pending: false, nativeSidebar: false };
        if (command === 'stream_events') return new Promise(() => {});
        if (command === 'browser_request') {
          window.__browserRequests.push(args.payload);
          if (args.payload.type === 'release' && args.payload.instruction && window.__blockPromptRelease) {
            return { state: 'human', resumed: false, blocked: 'Google Search is still asking for human verification.' };
          }
          if (args.payload.type === 'release' && args.payload.instruction) return { state: 'released', resumed: true };
          return { leaseId: 'lease-1', holder: 'mac-1', state: 'released', expiresAt: 0 };
        }
        if (command === 'send_command') {
          window.__sentCommands.push(args);
          return { kind: 'task', id: 'maps-task', revision: 2, updatedAt: '2026-11-25T14:25:00Z', data: { taskId: 'maps-task', state: 'running', goal: 'show me the best way to get to salem on maps from hyderabad' } };
        }
        if (command === 'query') {
          if (args.kind === 'snapshot') return { protocolVersion: 1, cursor: 1, records };
          if (args.kind === 'runtime') return { configured: true, model: 'deepseek:v4.1', browserEngine: 'chromium-headless', browserDirect: true, browserTakeover: true, browserPageStream: true, browserProtocol: 2 };
          if (args.kind === 'models') return { models: ['deepseek:v4.1'], defaultModel: 'deepseek:v4.1' };
          if (args.kind === 'events') return { events: [], hasMore: false, nextCursor: 1 };
          if (args.kind === 'workspace.files') return { files: [], truncated: false };
          if (args.kind === 'browser.frame') {
            return {
              sessionId: null,
              tabs: [{ tabId: 'maps-tab', title: 'Google Maps', url: records[2].data.url, active: true, loading: false, document: 1, viewport: 0 }],
              controlEpoch: 'ep-1',
              control: { leaseId: 'lease-1', holder: 'mac-1', state: 'human', expiresAt: Date.now() + 30000 },
              session: { state: 'idle', mode: 'human', url: 'https://www.google.com/maps/dir/Chennai,+Tamil+Nadu/Vellore,+Tamil+Nadu/Salem,+Tamil+Nadu/' },
            };
          }
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    };
  });

  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await openInitialTestChat(page);
  await page.getByRole('textbox', { name: 'Message Outpost' }).waitFor();

  // 1. Verify 2-stage sidebar (Open 222px <-> Compact 52px icon rail)
  const openBox = await page.locator('#app-sidebar').boundingBox();
  check(openBox && Math.abs(openBox.width - 222) <= 2, `Open sidebar width is ~222px (got ${openBox?.width})`);

  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
  const compactBox = await page.locator('#app-sidebar').boundingBox();
  check(compactBox && Math.abs(compactBox.width - 52) <= 2, `Compact sidebar rail width is ~52px (got ${compactBox?.width})`);

  await page.keyboard.press('Control+b');
  await page.locator('#app-sidebar:not([data-compact])[data-motion="open"]').waitFor();
  const expandedBox = await page.locator('#app-sidebar').boundingBox();
  check(expandedBox && Math.abs(expandedBox.width - 222) <= 2, `Re-expanded sidebar restores 222px width (got ${expandedBox?.width})`);

  // 2. Verify layman-friendly chat & minimal monochrome cards (no colored left stripe!)
  const conversationText = await page.locator('.conversation').innerText();
  check(!conversationText.includes('PID=2087777'), 'Raw PID shell command is hidden in Compact mode');
  check(!conversationText.includes('provider_request_failed'), 'Raw provider_request_failed token is hidden by default');
  check(!conversationText.includes('explicitly resume Pi'), 'Internal Pi jargon is replaced with plain English');
  check(conversationText.includes('Checked browser connection'), 'Diagnostic commands show plain-English step labels');
  check(conversationText.includes('Waited for page or process to respond'), 'Sleep commands show plain-English step labels');
  check(conversationText.includes('You’re in control of Chrome'), 'Takeover card renders plain-English title');
  check(conversationText.includes('The AI service didn’t respond in time'), 'Provider error renders plain-English recovery card');

  const copy = page.getByRole('button', { name: 'Copy task context', exact: true });
  check(await copy.count() === 1 && await page.locator('.conversation-run').last().locator('footer').getByRole('button', { name: 'Copy task context' }).count() === 1,
    'Copy task context appears once beneath the latest Outpost response');
  check(await page.locator('.task-workspace-heading').getByRole('button', { name: 'Copy task context' }).count() === 0, 'The workspace header has no copy button');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { window.__copiedTaskContext = value; } } }));
  await copy.click();
  await page.waitForFunction(() => window.__copiedTaskContext?.startsWith('# Prior Outpost task\n') && window.__copiedTaskContext.includes('## Goal\nshow me the best way') && !window.__copiedTaskContext.includes('## Tool calls'));
  check((await copy.getAttribute('title'))?.startsWith('Task context copied'), 'Single click writes the standard task handoff without tool calls');
  await copy.click();
  await page.waitForFunction(() => window.__copiedTaskContext?.includes('## Tool calls\n') && window.__copiedTaskContext.includes('`'));
  check((await copy.getAttribute('title')) === 'Task context copied with tool calls and args.', 'Second click copies task handoff including tool calls and args');

  const cardBorder = await page.locator('.task-status-card').first().evaluate(node => {
    const s = getComputedStyle(node);
    return { leftW: s.borderLeftWidth, topW: s.borderTopWidth, leftC: s.borderLeftColor, topC: s.borderTopColor };
  });
  check(cardBorder.leftW === cardBorder.topW && cardBorder.leftC === cardBorder.topC, 'Minimal status card has uniform hairline border with no thick colored side stripe');

  // Verify composer status translates "Action outcome unknown"
  check((await page.locator('.composer-run-label').innerText()) === 'Needs a quick check', 'Composer translates Action outcome unknown for laymen');

  // 3. Verify NO task top bar ever + single-button 3-stage workspace cycle: Closed -> Split Browser -> Full Window -> Closed
  const taskViewBox = await page.locator('.task-view').boundingBox();
  const columnsBox = await page.locator('.task-columns').boundingBox();
  check(taskViewBox && columnsBox && Math.abs(columnsBox.y - taskViewBox.y) <= 1, `No task top bar steals vertical space (taskView.y=${taskViewBox?.y}, columns.y=${columnsBox?.y})`);
  check(await page.locator('.task-layout-modes').count() === 0, 'Header omits Chat/Split/Full window segmented pill');
  const toggle = page.locator('.task-workspace-toggle[data-workspace-stage]');
  const closedToggleBox = await toggle.boundingBox();
  check(await toggle.getAttribute('data-workspace-stage') === 'closed', 'Workspace toggle starts in closed stage');

  // Press 1: Closed -> Split Browser (Files drawer starts hidden so Chrome gets full width, no overlap with enlarge button)
  await toggle.click();
  await page.locator('#task-resources').waitFor({ state: 'visible' });
  check(await toggle.getAttribute('data-workspace-stage') === 'split', 'First click opens split browser workspace');
  check(await page.locator('#workspace-files').isHidden(), 'Files drawer starts closed on Browser tab so Chrome has full width');
  const address = page.getByRole('textbox', { name: 'Search or enter a URL' });
  await page.waitForFunction(() => document.querySelector('.browser-address input')?.value.startsWith('https://www.google.com/maps/'));
  check((await address.inputValue()).includes('www.google.com/maps/'), 'Browser address bar displays the active tab URL');
  const splitToggleBox = await toggle.boundingBox();
  const enlargeBox = await page.getByRole('button', { name: 'Expand browser', exact: true }).boundingBox();
  check(closedToggleBox && splitToggleBox && Math.abs(splitToggleBox.x - closedToggleBox.x) <= 1 && Math.abs(splitToggleBox.y - closedToggleBox.y) <= 1, 'Toggle button stays pinned in same spot after opening split');
  check(splitToggleBox && enlargeBox && enlargeBox.x + enlargeBox.width <= splitToggleBox.x - 4, 'Floating workspace toggle does not overlap browser toolbar buttons');

  // Press 2: Split Browser -> Full Window Browser (same button position!)
  await toggle.click();
  await page.locator('.workspace-panel[data-full-window="true"]').waitFor();
  check(await toggle.count() === 1, 'Exactly one workspace cycle button is rendered in full-window mode');
  check(await toggle.getAttribute('data-workspace-stage') === 'full', 'Second click expands browser to full window');
  const fullBox = await page.locator('#task-resources').boundingBox();
  check(fullBox && Math.abs(fullBox.width - 1440) <= 2 && Math.abs(fullBox.height - 920) <= 2, 'Full window browser covers 100% of the Outpost window');
  check(await page.getByRole('button', { name: 'Close workspace', exact: true }).isVisible(), 'Full window tab strip provides a Close workspace button');
  const fullToggleBox = await toggle.boundingBox();
  check(
    fullBox && fullToggleBox && fullToggleBox.x + fullToggleBox.width >= fullBox.width - 20 && fullToggleBox.y < 30,
    `Full-window toggle sits at the right end of the tab strip (${fullToggleBox?.x},${fullToggleBox?.y})`,
  );

  // Press 3: Full Window Browser -> Closed (Chat only)
  await toggle.click();
  await page.locator('#task-resources').waitFor({ state: 'hidden' });
  check(await toggle.getAttribute('data-workspace-stage') === 'closed', 'Third click closes workspace back to chat');

  // Open Full Window directly from the Takeover card, then Esc exits back to Split
  await page.locator('.task-status-card').getByRole('button', { name: 'Full window', exact: true }).click();
  await page.locator('.workspace-panel[data-full-window="true"]').waitFor();
  await page.keyboard.press('Escape');
  check(await page.locator('.workspace-panel[data-full-window="true"]').count() === 0, 'Escape exits full-window browser back to split');
  check(await page.locator('#task-resources').isVisible(), 'Escape from full-window returns to split workspace');

  const composer = page.getByRole('textbox', { name: 'Message Outpost' });
  await composer.fill('Continue with this route');
  await page.evaluate(() => { window.__blockPromptRelease = true; });
  await page.getByRole('button', { name: 'Send & continue', exact: true }).click();
  await page.getByText('Google Search is still asking for human verification.').waitFor();
  check(await composer.inputValue() === 'Continue with this route', 'Blocked handoff preserves the prompt draft');
  await page.evaluate(() => { window.__blockPromptRelease = false; });
  await composer.press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('.reply-composer textarea')?.value === '');
  const handoff = await page.evaluate(() => ({
    request: window.__browserRequests.filter(request => request.type === 'release').at(-1),
    commands: window.__sentCommands,
  }));
  check(handoff.request.resume && handoff.request.instruction.text === 'Continue with this route' && handoff.commands.length === 0,
    'Sending hands back the current browser with the prompt in one request');

  // Clicking Hand back & continue releases lease AND resumes task in one step
  await page.locator('.task-status-card').getByRole('button', { name: 'Hand back & continue', exact: true }).click();
  await page.waitForFunction(() => window.__browserRequests.some(r => r.type === 'release') && window.__sentCommands.some(c => c.kind === 'task.resume'));
  check(true, 'Hand back & continue releases browser control and resumes task in one step');

  // 4. Verify stale/closed/released task does NOT show "You're in control of Chrome" unnecessarily
  await page.locator('button[data-task-id="stale-task"]').click();
  await page.locator('.conversation').getByText('old browser task with stale blocker').waitFor();
  check(await page.locator('.task-status-card').count() === 0, 'Stale takeover blocker with closed/released browser never shows takeover card unnecessarily');

  check(errors.length === 0, `No runtime errors: ${errors.join('; ')}`);
  console.log(`PASS: ${checks} redesigned Outpost UX checks (${engine.name()})`);
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
