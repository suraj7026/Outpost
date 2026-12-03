import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { chromium, webkit } from 'playwright';
import { openInitialTestChat } from '../chat-test-navigation.mjs';

const root = resolve('desktop/dist');
const server = createServer((request, response) => {
  const file = resolve(root, new URL(request.url, 'http://local').pathname.slice(1) || 'index.html');
  if (!file.startsWith(root + '/') || !existsSync(file)) { response.writeHead(404).end(); return; }
  response.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.woff2': 'font/woff2' }[extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const engine = process.env.OUTPOST_TEST_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
const fixture = { snapshot: { cursor: 1, protocolVersion: 1, records: [
  { kind: 'task', id: 'task', revision: 1, updatedAt: '2026-10-30T12:00:00Z', data: { goal: 'Sidebar fixture', profile: 'operations', state: 'paused' } },
  { kind: 'message', id: 'message', revision: 1, updatedAt: '2026-10-30T12:00:00Z', data: { taskId: 'task', author: 'assistant', text: '## Recorded inspection\n\nSynthetic output, no server operations.\n\n'.repeat(60) } },
] }, runtime: {}, models: { models: ['fixture:cloud'], defaultModel: 'fixture:cloud' } };
let checks = 0; const errors = [];
const check = (value, label) => { assert.ok(value, label); checks++; };
const controls = (page, visible, vertical) => page.waitForFunction(({ visible, vertical }) => {
  const last = window.__controlFrames.at(-1);
  return !!last && last.visible === visible && (vertical === undefined || Boolean(last.vertical) === vertical);
}, { visible, vertical });
const frame = page => page.locator('.main-shell').boundingBox();

async function open(width, colorScheme = 'dark') {
  const page = await browser.newPage({ viewport: { width, height: 850 }, colorScheme });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ fixture }) => {
    window.isTauri = true; window.__controls = []; window.__controlFrames = []; let sequence = 0;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Sidebar fixture (Macintosh)' });
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback() { return ++sequence; }, unregisterCallback() {},
      async invoke(command, args) {
        if (command === 'plugin:window|set_theme' && args?.label === 'main' && [null, 'light', 'dark'].includes(args.value)) return;
        if (command === 'environment_list') return { registry: { version: 1, legacyMutationsRetired: false, selectedEnvironmentId: null, environments: {} }, legacy: { endpoint: null, pending: false } };
        if (command === 'setup_list' || command === 'setup_history_list') return [];
        if (command === 'disconnect' || command === 'set_window_blur' || command === 'connections_wake') return;
        if (command === 'set_sidebar_window_controls') { window.__controls.push(args.visible); window.__controlFrames.push(args); return; }
        if (command === 'sidebar_pointer_inside') return false;
        if (command === 'connection_info') return { endpoint: 'Synthetic transport', deviceId: 'fixture', pending: false, nativeSidebar: false };
        if (command === 'query') return args.kind === 'events' ? { events: [], hasMore: false, nextCursor: 1 } : fixture[args.kind];
        if (command === 'stream_events') return new Promise(() => {});
        throw new Error(`Unexpected command: ${command}`);
      },
    };
  }, { fixture });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await openInitialTestChat(page);
  await page.getByRole('textbox', { name: 'Message Outpost' }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

try {
  mkdirSync('/tmp/outpost-sidebar', { recursive: true });
  for (const scheme of ['dark', 'light']) {
    const page = await open(1320, scheme);
    await controls(page, true, false);
    check(await page.locator('#app-sidebar .sidebar-chrome button').count() === 1, 'One state-aware sidebar control replaces Close and Pin');
    check(await page.locator('.topbar, .task-heading, .task-title').count() === 0, 'Content headers are removed, not hidden with their sidebar controls');
    check(await page.locator('.conversation').evaluate(node => node.getBoundingClientRect().top - document.querySelector('.main-shell').getBoundingClientRect().top <= 32), 'Conversation starts at the workspace top without a reserved header row');
    check(await page.locator('#app-sidebar .brand').count() === 0, 'Sidebar brand is removed from the DOM');

    const geometry = () => page.evaluate(() => {
      const box = selector => { const rect = document.querySelector(selector).getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width }; };
      return { sidebar: box('#app-sidebar'), navigation: box('.web-sidebar nav'), chrome: box('.sidebar-chrome'), control: box('.sidebar-chrome button') };
    });
    const centeredControls = () => page.evaluate(() => {
      const nativeFrame = window.__controlFrames.at(-1);
      const button = document.querySelector('.sidebar-chrome button').getBoundingClientRect();
      return !nativeFrame.vertical
        && Math.abs(nativeFrame.y - document.querySelector('.new-task-button').getBoundingClientRect().top / 2) < .5
        && Math.abs(nativeFrame.y - (button.top + button.height / 2)) < .5;
    });
    check(await centeredControls(), 'Horizontal traffic lights and sidebar control share the vertical midpoint in expanded mode');
    const anchor = await geometry();
    const nativeRequests = await page.evaluate(() => window.__controlFrames.length);
    for (const width of [1601, 1600, 1599, 1151, 1150, 1149, 901, 900, 901, 1151, 1320]) {
      await page.setViewportSize({ width, height: width === 900 ? 600 : 850 });
      await page.waitForTimeout(40);
      assert.deepEqual(await geometry(), anchor, `Sidebar/header geometry stays anchored through ${width}px resize`); checks++;
      check(await centeredControls(), 'Traffic lights remain centered after resizing');
      check(await page.evaluate(() => window.__controlFrames.length) === nativeRequests, 'Resizing does not queue duplicate or stale native button positions');
    }

    const expanded = await frame(page);
    const expandedEdge = await page.evaluate(() => {
      const main = document.querySelector('.main-shell'), side = document.querySelector('#app-sidebar');
      const m = main.getBoundingClientRect(), s = side.getBoundingClientRect();
      return { mTop: m.top, mRight: innerWidth - m.right, mBottom: innerHeight - m.bottom, mRadius: getComputedStyle(main).borderRadius, sLeft: s.left, sTop: s.top, sBottom: innerHeight - s.bottom };
    });
    check(expandedEdge.mTop === 0 && expandedEdge.mRight === 0 && expandedEdge.mBottom === 0 && expandedEdge.mRadius === '0px' && expandedEdge.sLeft === 0 && expandedEdge.sTop === 0 && expandedEdge.sBottom === 0, 'Expanded layout is edge to edge with zero outer inset');
    await page.screenshot({ path: `/tmp/outpost-sidebar/${engine.name()}-expanded-${scheme}.png` });
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
    await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
    await controls(page, true, true);

    const compactFrame = await frame(page);
    const compactSidebar = await page.locator('#app-sidebar').boundingBox();
    check(compactSidebar && Math.abs(compactSidebar.x) <= 1 && Math.abs(compactSidebar.top ?? compactSidebar.y) <= 1 && Math.abs(compactSidebar.width - 52) <= 1, `Compact rail spans edge-to-edge x=0..52px (got x=${compactSidebar?.x}, w=${compactSidebar?.width})`);
    check(Math.abs(compactFrame.x - 52) <= 1 && compactFrame.y === 0 && compactFrame.width > expanded.width + 160, 'Compact rail frees horizontal workspace width edge to edge');

    const verticalFrame = await page.evaluate(() => window.__controlFrames.at(-1));
    check(verticalFrame.visible === true && verticalFrame.vertical === true, 'Compact mode positions native macOS traffic lights vertically');
    check(Math.abs(verticalFrame.x - 26) <= 1 && Math.abs(verticalFrame.y - 22) <= 1, `Vertical traffic lights anchor at rail center (got x=${verticalFrame.x}, y=${verticalFrame.y})`);

    // Verify minimal compact icon set and vertical traffic-light clearance.
    const railButtons = await page.locator('#app-sidebar .compact-rail-button').evaluateAll(nodes =>
      nodes.map(node => ({ label: node.textContent.trim(), rect: node.getBoundingClientRect().toJSON(), current: node.getAttribute('aria-current') }))
    );
    assert.deepEqual(
      railButtons.map(b => b.label),
      ['Expand sidebar', 'New task', 'Tasks', 'Machines', 'All chats', 'Find a task', 'Settings'],
      'Compact rail renders minimal top icons and bottom Search + Settings',
    );
    checks++;
    check(railButtons[0].rect.top >= 74, `First compact icon clears vertical traffic lights (top=${railButtons[0].rect.top})`);
    check(railButtons.every(b => Math.abs((b.rect.left + b.rect.width / 2) - 26) <= 1 && Math.abs(b.rect.width - 34) <= 1 && Math.abs(b.rect.height - 34) <= 1), 'All compact icons are 34x34 and horizontally centered');
    check(railButtons.at(-1).rect.top > 750 && railButtons.at(-2).rect.bottom <= railButtons.at(-1).rect.top, 'Search and Settings sit pinned at the bottom of the compact rail');
    check(railButtons.find(b => b.label === 'Tasks').current === 'page', 'Active section is highlighted in compact rail');

    await page.screenshot({ path: `/tmp/outpost-sidebar/${engine.name()}-compact-${scheme}.png` });

    // Clicking nav items in compact rail navigates while staying compact.
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('heading', { name: 'Settings', level: 1, exact: true }).waitFor();
    check(await page.locator('#app-sidebar').getAttribute('data-compact') === 'true', 'Navigating to Settings stays in compact mode');
    check(await page.getByRole('button', { name: 'Settings', exact: true }).getAttribute('aria-current') === 'page', 'Settings icon gets active highlight in compact rail');
    await page.locator('.appearance-preview').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `/tmp/outpost-sidebar/${engine.name()}-compact-settings-${scheme}.png` });

    // Search icon temporarily peeks expanded sidebar and Escape returns to compact.
    await page.getByRole('button', { name: 'Find a task', exact: true }).click();
    await page.getByRole('textbox', { name: 'Find a task', exact: true }).waitFor();
    await controls(page, true, false);
    check(await page.locator('#task-search').evaluate(node => node === document.activeElement), 'Compact Search expands sidebar and focuses search');
    check(await page.evaluate(() => JSON.parse(localStorage.getItem('outpost.appearance.v1')).sidebarCollapsed), 'Peeking search does not overwrite saved compact preference');
    await page.keyboard.press('Escape');
    await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
    await controls(page, true, true);
    check(await page.locator('.main-shell').evaluate(node => node === document.activeElement), 'Escape from search peek returns to compact rail and restores workspace focus');

    // Reload preserves compact mode and vertical traffic lights.
    await page.reload();
    await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
    await controls(page, true, true);
    check(Math.abs((await frame(page)).x - 52) <= 1, 'Compact layout persists across reload');

    // Expand sidebar button restores full expanded mode and persists.
    await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
    await page.locator('#app-sidebar:not([data-compact])[data-motion="open"]').waitFor();
    await controls(page, true, false);
    assert.deepEqual(await frame(page), expanded, 'Expanding from compact rail restores exact expanded frame'); checks++;
    check(await page.evaluate(() => !JSON.parse(localStorage.getItem('outpost.appearance.v1')).sidebarCollapsed), 'Expand persists sidebarCollapsed=false');

    // Cmd+B toggles cleanly between expanded and compact.
    await page.keyboard.press('Meta+b');
    await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
    await controls(page, true, true);
    await page.keyboard.press('Meta+b');
    await page.locator('#app-sidebar:not([data-compact])[data-motion="open"]').waitFor();
    await controls(page, true, false);

    // Reduced motion disables animations while preserving compact/expanded toggle.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
    await page.locator('#app-sidebar[data-compact="true"][data-motion="open"]').waitFor();
    check(await page.evaluate(() => document.getAnimations().filter(a => a.effect.target === document.querySelector('.app-shell') || a.effect.target === document.querySelector('#app-sidebar')).length === 0), 'Reduce Motion disables sidebar animations');

    await page.close();
  }

  // Narrow viewport retains overlay drawer behavior without overflow.
  const narrowPage = await open(390);
  await narrowPage.locator('#app-sidebar').waitFor({ state: 'hidden' });
  await controls(narrowPage, false);
  const before = await frame(narrowPage);
  await narrowPage.getByRole('button', { name: 'Show sidebar', exact: true }).click();
  await narrowPage.locator('#app-sidebar[data-motion="open"]').waitFor();
  await controls(narrowPage, true, false);
  assert.deepEqual(await frame(narrowPage), before); checks++;
  await narrowPage.keyboard.press('Escape');
  await narrowPage.locator('#app-sidebar').waitFor({ state: 'hidden' });
  await controls(narrowPage, false);
  check(await narrowPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No narrow-layout overflow');
  await narrowPage.close();

  check(errors.length === 0, errors.join('\n'));
  console.log(`PASS: ${checks} compact sidebar checks (${engine.name()}); vertical traffic lights, minimal rail, search peek, persistence, reduced motion and narrow drawer.`);
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
