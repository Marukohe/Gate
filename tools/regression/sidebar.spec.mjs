import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Requests through a service worker bypass page.route in WebKit, so the added server would disappear.
test.use({ serviceWorkers: 'block' });

// Add a second server behind another Gate with a long repository list. Everything else is the real monitor response.
async function withPeerServer(page) {
  await page.route('**/api/monitor', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const snapshot = await response.json();
    const [first] = snapshot.servers.filter((server) => server.tool !== 'ssh');
    const session = first.sessions[0];
    snapshot.servers.push({ ...first, id: 'peer-connection', name: 'Production', host: 'peer.example', createdAt: 9e12, hasFilters: true,
      gatewayId: 'office', gatewayName: 'Office gateway in the main building',
      sessions: Array.from({ length: 60 }, (_, i) => ({ ...session, id: `peer-${i}`, name: `Peer task ${i}`, cwd: '/srv/shop', projectPath: '/srv/shop',
        state: i ? 'idle' : 'running', updatedAt: session.updatedAt - i })) });
    await route.fulfill({ response, json: snapshot });
  });
}

// One server with a waiting and a running session among many, as the first Gate of two. `change` edits the snapshot further.
async function withBusyServer(page, change = () => {}) {
  await page.route('**/api/monitor', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const snapshot = await response.json();
    const account = snapshot.servers.find((server) => server.tool === 'ssh');
    const first = snapshot.servers.find((server) => server.tool !== 'ssh');
    const session = first.sessions[0];
    first.sessions = Array.from({ length: 181 }, (_, i) => ({ ...session, id: `busy-${i}`, name: `Task ${i}`, state: ['waiting', 'running'][i] ?? 'idle' }));
    change({ snapshot, first, account: account ?? { ...first, id: 'account', tool: 'ssh', sessions: [], error: undefined, state: 'connected' } });
    await route.fulfill({ response, json: snapshot });
  });
}
const failTool = ({ snapshot, first }) => snapshot.servers.push({ ...first, id: 'broken-tool', tool: 'antigravity', toolName: 'Antigravity', state: 'error', error: 'Could not start', sessions: [] });
const foldServer = async (page) => {
  const toggle = page.getByRole('button', { name: /^(Collapse|Expand) Development/ });
  await toggle.focus();
  if (await toggle.getAttribute('aria-expanded') === 'true') await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
};
// The name stays readable, and neither it nor the state reaches below the buttons.
async function expectReadableServer(page, { least, buttons }) {
  const header = page.locator('.server-group-header').first();
  const [name, status, actions, row] = await Promise.all([header.locator('.server-title > .truncate'), header.locator('.row-status'), header.locator('.row-actions'), header].map((part) => part.boundingBox()));
  expect(name.width).toBeGreaterThanOrEqual(least);
  if (buttons) expect(Math.max(name.x + name.width, status.x + status.width)).toBeLessThanOrEqual(actions.x + 1);
  // Only the name of a failed tool may be cut off.
  for (const part of await header.locator('.row-summary > :not([data-problem])').all()) {
    const { x, width } = await part.boundingBox();
    expect(x + width).toBeLessThanOrEqual(status.x + status.width + 0.5);
  }
  expect(Math.min(name.y, status.y)).toBeGreaterThanOrEqual(row.y);
  expect(Math.max(name.y + name.height, status.y + status.height)).toBeLessThanOrEqual(row.y + row.height);
  return row.height;
}

test('a failed account leaves the state of the other accounts visible', async ({ page, gate }) => {
  let allFailed = false;
  await withBusyServer(page, ({ snapshot, first, account }) => {
    snapshot.servers = [{ ...account, id: 'works', host: first.host, port: first.port }, first,
      { ...account, id: 'fails', host: first.host, port: first.port, username: 'other', state: 'error', error: 'Permission denied' }];
    if (allFailed) snapshot.servers = snapshot.servers.map((server) => ({ ...server, state: 'error', error: 'Permission denied' }));
  });
  await gate.open(page);
  await foldServer(page);
  const status = page.locator('.server-group-header .row-status');
  await expect(status).toHaveText('1 needs you1 account failed1 running');
  await expect(status.locator('.row-summary')).toHaveAttribute('title', '1 needs you · 1 account failed · 1 running');
  await expect(status.locator('[data-tone="running"]')).toBeVisible();
  allFailed = true;
  await expect(status).toHaveText('Cannot connect', { timeout: 15_000 });
});

test('the narrowest sidebar keeps the server name beside its state', async ({ page, gate }) => {
  await page.addInitScript(() => localStorage.setItem('gate-sidebar-widths', JSON.stringify({ sessions: 260 })));
  await withBusyServer(page, failTool);
  await gate.open(page);
  await expect(page.locator('.server-group-header .row-status')).toHaveText('Antigravity failed');
  const height = await expectReadableServer(page, { least: 70 });
  await foldServer(page);
  expect(await expectReadableServer(page, { least: 70 })).toBe(height);
  // The state is not cut off, and the buttons that replace it do not cover the name.
  expect(await page.locator('.server-group-header .row-status').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  const header = page.locator('.server-group-header').first();
  const [name, actions] = await Promise.all(['.server-title > .truncate', '.row-actions'].map((part) => header.locator(part).boundingBox()));
  expect(name.x + name.width).toBeLessThanOrEqual(actions.x + 1);
});

// Text on its own fill, both read back as painted sRGB.
const contrast = (locator) => locator.evaluate((node) => {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const light = (color) => {
    context.fillStyle = color; context.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((part) => (part /= 255) <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const { color, backgroundColor } = getComputedStyle(node);
  const [low, high] = [light(color), light(backgroundColor)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
});

test('repositories are separate boxes below their server, and headings that stick hide the rows below', async ({ page, gate }) => {
  await withBusyServer(page, ({ snapshot, first }) => {
    first.sessions = first.sessions.slice(0, 60).map((session, i) => ({ ...session, state: 'running', cwd: `/srv/repo-${i % 3}`, projectPath: `/srv/repo-${i % 3}` }));
    snapshot.pinnedSessions = [0, 1].map((i) => JSON.stringify([first.id, first.sessions[i].id]));
  });
  await gate.open(page);
  for (const dark of [false, true]) {
    await page.evaluate((value) => { localStorage.setItem('gate-dark-mode', String(value)); localStorage.setItem('gate-theme', value ? 'dark' : 'light'); }, dark);
    await page.reload();
    await expect(page.locator('.project-group .session-row')).toHaveCount(60);
    const look = await page.evaluate(() => {
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const light = (color) => {
        context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((part) => (part /= 255) <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const boxes = [...document.querySelectorAll('.project-sessions')];
      const names = [...document.querySelectorAll('.server-title > .truncate, .project-name, .monitor-session > .truncate')].map((node) => node.getBoundingClientRect().x);
      const row = document.querySelectorAll('.project-sessions .session-row')[1];
      const line = getComputedStyle(row, '::after');
      const fill = getComputedStyle(boxes[0]);
      const [low, high] = [light(line.borderTopColor), light(fill.backgroundColor)].sort((a, b) => a - b);
      return { names: [...new Set(names)], boxes: boxes.map((box) => { const style = getComputedStyle(box); return [style.borderTopWidth, style.borderTopLeftRadius, style.boxShadow].join(); }),
        apart: boxes[1].parentElement.querySelector('.project-name').getBoundingClientRect().top - boxes[0].getBoundingClientRect().bottom,
        server: getComputedStyle(document.querySelector('.server-body')).borderTopWidth,
        contrast: (high + 0.05) / (low + 0.05), lineStart: row.getBoundingClientRect().x + parseFloat(line.left), ground: getComputedStyle(document.querySelector('.gate-sidebar')).backgroundColor === fill.backgroundColor };
    });
    expect(look.names).toHaveLength(1);
    expect(look.lineStart).toBe(look.names[0]);
    expect(look.contrast).toBeGreaterThanOrEqual(1.33);
    expect(look).toMatchObject({ boxes: Array(3).fill('1px,8px,none'), server: '0px', ground: false });
    expect(look.apart).toBeGreaterThanOrEqual(12);
  }
  // In the middle of the first and of a later repository, only headings are painted down to the rows.
  for (const index of [0, 1]) {
    const heading = page.locator('.project-group > h3').nth(index);
    const found = await heading.evaluate((node) => {
      const list = node.closest('.sidebar-list'), header = document.querySelector('.server-group-header');
      list.scrollTop += node.nextElementSibling.getBoundingClientRect().top - list.getBoundingClientRect().top + 200;
      const top = list.getBoundingClientRect().top, bottom = node.getBoundingClientRect().bottom, x = node.getBoundingClientRect().x + 60;
      const through = [];
      for (let y = top + 0.5; y < bottom; y += 0.5) if (!document.elementFromPoint(x, y)?.closest('.server-group-header, .project-group > h3')) through.push(y - top);
      return { through, header: header.getBoundingClientRect().top - top, joined: node.getBoundingClientRect().top - header.getBoundingClientRect().bottom };
    });
    expect(found).toEqual({ through: [], header: 0, joined: 0 });
  }
  // Folded repositories in a row take no more room than session rows.
  await page.locator('.project-heading').evaluateAll((nodes) => nodes.forEach((node) => node.click()));
  await expect(page.locator('.project-group .session-row')).toHaveCount(0);
  const tops = await page.locator('.project-heading').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
  expect([tops[1] - tops[0], tops[2] - tops[1]]).toEqual([34, 34]);
});

test('session rows keep a mark for every state and names do not move when it changes', async ({ page, gate }) => {
  let state = 'idle', lost = false;
  await withBusyServer(page, ({ snapshot, first }) => {
    first.sessions = [{ ...first.sessions[0], state }];
    if (lost) Object.assign(first, { state: 'error', error: 'Connection lost' });
    snapshot.pinnedSessions = [JSON.stringify([first.id, first.sessions[0].id])];
  });
  await gate.open(page);
  const rows = [page.getByRole('region', { name: 'Pinned sessions' }), page.locator('.project-group')].map((part) => part.locator('.monitor-session'));
  const heading = page.locator('.project-heading');
  const look = (locator) => locator.evaluate((node) => { const { width, height, backgroundColor, borderTopWidth, borderTopColor, opacity } = getComputedStyle(node); return { width, height, backgroundColor, borderTopWidth, borderTopColor, opacity }; });
  const place = async (row) => { const box = await row.locator(':scope > .truncate').boundingBox(); return [box.x, box.width]; };
  // Keep the repository open whatever its session does.
  if (await heading.getAttribute('aria-expanded') === 'false') await heading.click();
  await expect(rows[1]).toBeVisible();
  const places = await Promise.all(rows.map(place));
  const ring = await look(page.locator('.status-filters .monitor-none').first());
  expect(ring.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  for (const row of rows) expect(await look(row.locator('.monitor-dot'))).toEqual(ring);
  for (const next of ['running', 'waiting', 'saved', 'unknown']) {
    state = next === 'unknown' ? 'idle' : next;
    lost = next === 'unknown';
    for (const [i, row] of rows.entries()) {
      const dot = row.locator('.monitor-dot');
      await expect(dot).toHaveClass(next === 'saved' ? /monitor-none/ : new RegExp(`monitor-${next}`), { timeout: 15_000 });
      if (next === 'saved') expect(await look(dot)).toEqual(ring);
      else expect((await look(dot)).backgroundColor).not.toBe(ring.backgroundColor);
      expect(await place(row)).toEqual(places[i]);
    }
  }
});

test('each tool keeps its own readable tag colour in rows, pins and the attention list', async ({ page, gate }) => {
  const names = ['Codex', 'Antigravity', 'OpenCode', 'Pi', 'Claude Code', 'Qoder CLI', 'Other'];
  await withBusyServer(page, ({ snapshot, first }) => {
    const session = { ...first.sessions[0], state: 'waiting' };
    const tools = names.map((toolName, i) => ({ ...first, id: `tool-${i}`, toolName, tool: `tool-${i}`, sessions: [{ ...session, id: `s-${i}`, name: `Task ${i}` }] }));
    snapshot.servers = [...snapshot.servers.filter((server) => server !== first), ...tools];
    snapshot.pinnedSessions = tools.map((tool) => JSON.stringify([tool.id, tool.sessions[0].id]));
  });
  await gate.open(page);
  for (const dark of [false, true]) {
    await page.evaluate((value) => { localStorage.setItem('gate-dark-mode', String(value)); localStorage.setItem('gate-theme', value ? 'dark' : 'light'); }, dark);
    await page.reload();
    await expect(page.locator('.project-group .tool-tag')).toHaveCount(names.length);
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(dark);
    await page.getByRole('button', { name: 'Sessions and teams needing you' }).click();
    const lists = [page.locator('.project-group'), page.getByRole('region', { name: 'Pinned sessions' }), page.locator('[data-radix-popper-content-wrapper]')];
    const colours = [];
    for (const list of lists) {
      const found = {};
      for (const name of names) {
        const tag = list.locator('.tool-tag', { hasText: new RegExp(`^${name}$`) }).first();
        await expect(tag).toBeVisible();
        expect(await contrast(tag)).toBeGreaterThanOrEqual(4.5);
        expect(await tag.evaluate((node) => { const { fontSize, fontWeight, lineHeight, padding } = getComputedStyle(node); return [fontSize, fontWeight, lineHeight, padding].join(); })).toBe('10px,500,10px,2px 6px');
        found[name] = await tag.evaluate((node) => { const { color, backgroundColor, borderTopColor, boxShadow } = getComputedStyle(node); return [color, backgroundColor, borderTopColor, boxShadow].join(); });
      }
      expect(new Set(Object.values(found)).size).toBe(names.length);
      colours.push(found);
    }
    expect(colours[1]).toEqual(colours[0]);
    expect(colours[2]).toEqual(colours[0]);
  }
});

test('server menus keep every action reachable by keyboard and return the focus', async ({ page, gate }) => {
  await gate.open(page);
  const section = page.getByRole('region', { name: /sessions$/ }).filter({ has: page.getByRole('button', { name: /^Manage / }) });
  const manage = section.getByRole('button', { name: /^Manage / });
  await manage.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: /^Edit / })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(manage).toBeFocused();
  await expect(page.getByRole('complementary', { name: 'Sessions', exact: true })).toBeVisible();

  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: /^Filter sessions on / })).toBeFocused();
  await page.keyboard.press('Enter');
  const filters = page.getByRole('dialog');
  await expect(filters).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(filters).toBeHidden();
  await expect(manage).toBeFocused();

  // Without pins the section is gone, but its dialog stays reachable and gives the focus back.
  const servers = page.getByRole('button', { name: 'Servers', exact: true });
  await expect(page.getByRole('button', { name: 'Choose pinned sessions' })).toHaveCount(0);
  await servers.click();
  await page.getByRole('menuitem', { name: 'Choose pinned sessions…' }).click();
  await expect(page.getByRole('dialog', { name: 'Pin sessions' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(servers).toBeFocused();

  // Unpinning the last shortcut removes its section without losing the focus.
  await page.getByRole('button', { name: /^Pin Review/ }).click();
  await page.getByRole('region', { name: 'Pinned sessions' }).getByRole('button', { name: /^Unpin Review/ }).click();
  await expect(page.getByRole('region', { name: 'Pinned sessions' }).getByRole('button')).toHaveCount(0);
  await expect(servers).toBeFocused();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByLabel('Access token', { exact: true })).toBeVisible();
});

test('closing a menu or dialog leaves the focus where the user has moved it', async ({ page, gate }) => {
  await gate.open(page);
  // An open dialog hides the page from role queries, so find the composer by its label.
  const composer = page.getByLabel('Message', { exact: true });
  await expect(composer).toBeEnabled();
  // Move on to the composer the moment the layer is gone, before its own focus handling runs.
  const focusComposerAfter = (role) => composer.evaluate((input, selector) => {
    if (!window.focusLog) document.addEventListener('focusin', (event) =>
      window.focusLog.push(event.target === input ? 'composer' : event.target.outerHTML.slice(0, 80)));
    window.focusLog = [];
    const observer = new MutationObserver(() => {
      if (document.querySelector(selector)) return;
      observer.disconnect();
      window.focusLog = [];
      input.focus();
      setTimeout(() => { window.focusSettled = true; }, 100);
    });
    window.focusSettled = false;
    observer.observe(document.body, { childList: true, subtree: true });
  }, `[role="${role}"]`);
  const staysInComposer = async () => {
    await page.waitForFunction(() => window.focusSettled);
    expect(await page.evaluate(() => window.focusLog)).toEqual(['composer']);
    await expect(composer).toBeFocused();
  };

  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  const fold = page.getByRole('menuitem', { name: 'Collapse all servers' });
  await expect(fold).toBeVisible();
  await focusComposerAfter('menu');
  await fold.click();
  await staysInComposer();

  await page.getByRole('button', { name: /^Manage / }).click();
  await page.getByRole('menuitem', { name: /^Filter sessions on / }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await focusComposerAfter('dialog');
  await page.keyboard.press('Escape');
  await staysInComposer();
});

test('an open menu keeps its rows in place while the sidebar refreshes', async ({ page, gate }) => {
  await gate.open(page);
  const servers = page.getByRole('button', { name: 'Servers', exact: true });
  await expect(page.locator('.server-group')).toHaveCount(1);
  await servers.click();
  const fold = page.getByRole('menuitem', { name: 'Collapse all servers' });
  const before = await fold.boundingBox();
  await withPeerServer(page);
  // The list behind the menu refreshes, but a row must not move between aiming and clicking.
  await expect(page.locator('.server-group')).toHaveCount(2, { timeout: 15_000 });
  expect(await fold.boundingBox()).toEqual(before);
  await expect(page.getByRole('menuitem', { name: /^Production/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await servers.click();
  await expect(page.getByRole('menuitem', { name: /^Production/ })).toBeVisible();
});

test('the server menu shows one server and headings stay visible in a long list', async ({ page, gate }) => {
  await withPeerServer(page);
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.addInitScript(() => localStorage.setItem('gate-sidebar-widths', JSON.stringify({ sessions: 260 })));
  await gate.open(page);
  const peer = page.getByRole('region', { name: 'Production · Office gateway in the main building sessions' });
  await expect(peer).toBeVisible();
  // The gateway name gives way first in the narrowest sidebar.
  const fits = (text) => peer.getByText(text, { exact: true }).evaluate((node) => node.scrollWidth <= node.clientWidth);
  expect(await fits('Production')).toBe(true);
  expect(await fits('Office gateway in the main building')).toBe(false);
  // Hidden for want of room, it leaves one gap and not two between the name and the number of sessions.
  const gap = () => peer.locator('.server-title').evaluate((title) => {
    const [name, , count] = [...title.children].map((node) => node.getBoundingClientRect());
    return Math.round(count.left - name.right);
  });
  await peer.locator('.server-title > .truncate').evaluate((node) => { node.style.letterSpacing = '0.1em'; });
  expect(await gap()).toBe(9);
  await peer.locator('.server-title > .truncate').evaluate((node) => { node.style.letterSpacing = ''; });

  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^All servers/ })).toBeVisible();
  await page.getByRole('menuitem', { name: /^Production/ }).click();
  await expect(page.locator('.server-group')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Servers, showing Production/ })).toBeVisible();

  const list = page.locator('.sidebar-list');
  const last = peer.getByRole('button', { name: /^Peer task 45 / });
  await last.scrollIntoViewIfNeeded();
  const top = (await list.boundingBox()).y;
  const server = await peer.getByRole('button', { name: /^Collapse Production/ }).boundingBox();
  const project = await peer.getByRole('button', { name: 'Collapse sessions in shop' }).boundingBox();
  expect(server.y - top).toBeLessThan(40);
  expect(project.y).toBeGreaterThanOrEqual(server.y + server.height - 1);
  expect(project.y - top).toBeLessThan(80);

  await page.getByRole('button', { name: 'Back to all servers' }).click();
  await expect(page.locator('.server-group')).toHaveCount(2);
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Collapse all servers' }).click();
  // A folded server still reports its activity.
  await expect(peer.getByRole('button', { name: /^Expand Production/ }).getByText('1 running', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Expand all servers' }).click();
  await expect(peer.getByRole('button', { name: /^Collapse Production/ })).toBeVisible();
});

test('a server with an outdated tool shows a dot and opens its updates from the menu', async ({ page, gate }) => {
  let latest = '1.1.0';
  await page.route('**/api/monitor', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const snapshot = await response.json();
    const connection = snapshot.servers.find((server) => server.tool !== 'ssh');
    snapshot.servers = snapshot.servers.filter((server) => server.tool !== 'ssh');
    snapshot.servers.push({ ...connection, id: 'update-account', tool: 'ssh', sessions: [],
      installableTools: [{ id: connection.tool || 'codex', name: 'Codex', version: '1.0.0', latest }] });
    const headers = { ...response.headers() };
    delete headers.etag;
    await route.fulfill({ status: 200, headers, json: snapshot });
  });
  await page.route('**/update-account/ai-tools', (route) => route.fulfill({ json: { platform: 'Linux x64', tools: [
    { id: 'codex', name: 'Codex', source: 'openai.com', state: 'installed', signedIn: true, version: '1.0.0', latest: '1.1.0' },
  ] } }));
  await gate.open(page);
  const manage = page.getByRole('button', { name: /^Manage / });
  const dot = manage.locator('.update-dot');
  await expect(dot).toBeVisible();
  const [button, mark] = [await manage.boundingBox(), await dot.boundingBox()];
  expect(mark.width).toBeGreaterThan(4);
  expect(mark.x + mark.width).toBeLessThanOrEqual(button.x + button.width);
  expect(mark.y).toBeGreaterThanOrEqual(button.y);

  await manage.click();
  await page.getByRole('menuitem', { name: /^Update AI tools on / }).click();
  const tools = page.getByRole('dialog', { name: 'AI tools', exact: true });
  await expect(tools.getByRole('button', { name: 'Update', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tools).toBeHidden();
  await expect(manage).toBeFocused();

  // Once the tool is current, both hints disappear.
  latest = '1.0.0';
  await expect(dot).toHaveCount(0, { timeout: 15_000 });
  await manage.click();
  await expect(page.getByRole('menuitem', { name: /^Edit / })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /^Update AI tools on / })).toHaveCount(0);
});

const background = (locator) => locator.evaluate((node) => getComputedStyle(node).backgroundColor);
const clear = 'rgba(0, 0, 0, 0)';

test('a status filter is only filled while it is selected, even under the pointer', async ({ page, gate }) => {
  await gate.open(page);
  for (const name of ['Running', 'Needs you']) {
    const filter = page.getByRole('button', { name, exact: true });
    const before = await background(filter);
    await filter.hover();
    expect(await background(filter)).toBe(before);
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    expect(await background(filter)).not.toBe(before);
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'false');
    expect(await filter.evaluate((node) => node.matches(':hover'))).toBe(true);
    expect(await background(filter)).toBe(before);
  }
  // Rows still answer the pointer.
  const heading = page.getByRole('button', { name: /^Collapse Development/ });
  await heading.hover();
  expect(await background(heading)).not.toBe(clear);
});

// Which rows of a list show the line above them.
const lines = (rows) => rows.evaluateAll((nodes) => nodes.map((node) => {
  const line = getComputedStyle(node, '::after');
  return line.content !== 'none' && line.visibility === 'visible';
}));

test('a row under the pointer and the selected row have no line above or below their fill', async ({ page, gate }) => {
  // High enough that hovering never scrolls the list.
  await page.setViewportSize({ width: 1280, height: 1000 });
  await withBusyServer(page, ({ snapshot, first }) => {
    // Without headings, the status filter shows each repository's sessions as one list.
    first.sessions = first.sessions.slice(0, 6).map((session, i) => ({ ...session, state: 'running', cwd: `/srv/repo-${i < 4 ? 0 : 1}`, projectPath: `/srv/repo-${i < 4 ? 0 : 1}` }));
    snapshot.pinnedSessions = first.sessions.slice(0, 5).map(({ id }) => JSON.stringify([first.id, id]));
  });
  await gate.open(page);
  const places = (rows) => rows.evaluateAll((nodes) => nodes.map((node) => {
    const row = node.getBoundingClientRect(), name = node.querySelector('.monitor-session > .truncate').getBoundingClientRect();
    return [row.y, row.height, name.x];
  }));
  const pins = page.locator('.pinned-shortcuts .session-row'), sessions = page.locator('.project-group .session-row');
  const check = async (rows, groupStarts) => {
    await page.mouse.move(700, 5);
    const count = await rows.count(), rest = await lines(rows), before = await places(rows);
    expect(rest).toEqual(Array.from({ length: count }, (_, i) => !groupStarts.includes(i)));
    for (let i = 0; i < count; i++) {
      await rows.nth(i).hover();
      expect(await background(rows.nth(i))).not.toBe(clear);
      expect(await lines(rows)).toEqual(rest.map((line, row) => line && row !== i && row !== i + 1));
      expect(await places(rows)).toEqual(before);
    }
    await page.mouse.move(700, 5);
    expect(await lines(rows)).toEqual(rest);
  };
  await expect(pins).toHaveCount(5);
  await expect(sessions).toHaveCount(6);
  await check(pins, [0]);
  await check(sessions, [0, 4]);
  const running = page.getByRole('button', { name: 'Running', exact: true });
  await running.click();
  await expect(pins).toHaveCount(0);
  await check(sessions, [0]);
  await running.click();

  await pins.nth(1).locator('.monitor-session').click();
  await expect(pins.nth(1)).toHaveAttribute('data-selected', 'true');
  await page.mouse.move(700, 5);
  expect(await lines(pins)).toEqual([false, false, false, true, true]);
  expect(await lines(sessions)).toEqual([false, false, false, true, false, true]);
  // Next to the selected row, and with one row between.
  const selected = await background(pins.nth(1));
  await pins.nth(2).hover();
  expect(await lines(pins)).toEqual([false, false, false, false, true]);
  expect(await background(pins.nth(2))).not.toBe(selected);
  await pins.nth(3).hover();
  expect(await lines(pins)).toEqual([false, false, false, false, false]);
});

const opacity = (locator) => locator.evaluate((node) => getComputedStyle(node).opacity);

test('row buttons appear under the pointer and the keyboard focus without moving the row', async ({ page, gate }) => {
  await gate.open(page);
  const row = page.locator('.project-group .session-row').first();
  const header = page.locator('.server-group-header').first();
  for (const [entry, name, previous] of [[row, '.monitor-session > .truncate', '.project-heading'], [header, '.server-title > .truncate', '[aria-label="Add server"]']]) {
    const actions = entry.locator('.row-actions');
    const label = entry.locator('.session-tool, .row-status');
    const places = () => Promise.all([entry, entry.locator(name), entry.locator('.row-chevron')].map((part) => part.isVisible().then((shown) => shown && part.boundingBox())));
    await page.mouse.move(900, 500);
    const before = await places();
    expect(await opacity(actions)).toBe('0');
    await entry.hover();
    expect(await opacity(actions)).toBe('1');
    expect(await opacity(label)).toBe('0');
    expect(await places()).toEqual(before);
    // The name ends before the buttons start.
    const [text, buttons] = await Promise.all([entry.locator(name), actions].map((part) => part.boundingBox()));
    expect(text.x + text.width).toBeLessThanOrEqual(buttons.x + 1);
    await page.mouse.move(900, 500);
    expect(await opacity(actions)).toBe('0');
    await page.locator(previous).first().focus();
    await page.keyboard.press('Tab');
    await expect(entry.getByRole('button').first()).toBeFocused();
    await expect.poll(() => opacity(actions)).toBe('1');
    expect(await places()).toEqual(before);
    await page.getByLabel('Message', { exact: true }).focus();
    await expect.poll(() => opacity(actions)).toBe('0');
  }
});

test('frames keep their width when the list starts to scroll, and hidden sessions lead to the filters', async ({ page, gate }) => {
  await gate.open(page);
  const box = page.locator('.project-sessions').first();
  const { width, x } = await box.boundingBox();
  await withPeerServer(page);
  await expect(page.locator('.server-group')).toHaveCount(2, { timeout: 15_000 });
  expect(await page.locator('.sidebar-list').evaluate((node) => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
  const after = await box.boundingBox();
  expect([after.x, after.width]).toEqual([x, width]);
  const controls = await page.locator('.status-filters').boundingBox();
  expect([controls.x, controls.width]).toEqual([x, width]);
  await page.getByRole('region', { name: /^Production/ }).getByRole('button', { name: 'Some sessions are hidden by filters' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('Settings opens the Gate update while the header only shows it when there is one', async ({ page, gate }) => {
  let latestVersion = '1.0.0';
  await page.route('**/api/update', (route) => route.fulfill({ json: { version: '1.0.0', latestVersion, phase: 'idle' } }));
  await gate.open(page);
  const header = page.locator('.sidebar-header').getByRole('button', { name: 'Update Gate' });
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await expect(header).toHaveCount(0);
  await settings.click();
  const entry = page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Update Gate' });
  await expect(entry).toContainText('Up to date');
  latestVersion = '1.1.0';
  await entry.click();
  const updates = page.getByRole('dialog', { name: 'Update Gate', exact: true });
  await expect(updates.getByText('Version 1.1.0 is available')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(updates).toHaveCount(0);
  await expect(header).toBeVisible();
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toMatch(/^(Settings|Update Gate)$/);
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('a tap leaves no hover fill, while selected and open controls stay filled', async ({ page, gate }) => {
    await gate.open(page);
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
    for (const name of ['Running', 'Needs you']) {
      const filter = page.getByRole('button', { name, exact: true });
      const before = await background(filter);
      await filter.tap();
      await expect(filter).toHaveAttribute('aria-pressed', 'true');
      expect(await background(filter)).not.toBe(before);
      await filter.tap();
      await expect(filter).toHaveAttribute('aria-pressed', 'false');
      expect(await background(filter)).toBe(before);
    }
    const server = page.getByRole('button', { name: /^(Collapse|Expand) Development/ });
    await server.tap();
    await expect(server).toHaveAttribute('aria-expanded', 'false');
    expect(await background(server)).toBe(clear);
    await server.tap();
    for (const name of ['Servers', /^Manage /]) {
      const trigger = page.getByRole('button', { name, exact: typeof name === 'string' });
      // Emulated WebKit taps also send a mousedown that focuses the button, which closes the menu again.
      await trigger.press('Enter');
      await expect(page.getByRole('menu')).toBeVisible();
      expect(await background(trigger)).not.toBe(clear);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);
    }
  });

  for (const [width, sidebar] of [[320, null], [390, null], [1024, 260]]) {
    test(`a ${sidebar ?? width}px sidebar keeps server names readable`, async ({ page, gate }) => {
      await page.setViewportSize({ width, height: 800 });
      if (sidebar) await page.addInitScript((sessions) => localStorage.setItem('gate-sidebar-widths', JSON.stringify({ sessions })), sidebar);
      let change = () => {};
      await withBusyServer(page, (parts) => change(parts));
      await gate.open(page);
      const open = page.getByRole('button', { name: 'Open sidebar' });
      if (!sidebar && await open.isVisible()) await open.tap();
      await foldServer(page);
      const status = page.locator('.server-group-header .row-status').first();
      await expect(status).toHaveText('1 needs you1 running');
      const height = await expectReadableServer(page, { least: 70, buttons: true });
      change = failTool;
      await expect(status).toContainText('Antigravity failed', { timeout: 15_000 });
      expect(await expectReadableServer(page, { least: 70, buttons: true })).toBe(height);
      // Several Gates add a name, which gives way first.
      change = ({ snapshot, first }) => {
        Object.assign(first, { gatewayId: 'home', gatewayName: 'Home gateway in the study' });
        for (const server of snapshot.servers) if (server.tool === 'ssh') Object.assign(server, { gatewayId: 'home', gatewayName: first.gatewayName });
        snapshot.servers.push({ ...first, id: 'peer', name: 'Production', host: 'peer.example', gatewayId: 'office', gatewayName: 'Office', sessions: [] });
      };
      await expect(page.locator('.server-gateway').first()).toBeAttached({ timeout: 15_000 });
      // Folding is remembered for each Gate, so this one starts open.
      await foldServer(page);
      await expect(status).toHaveText('1 needs you1 running');
      expect(await expectReadableServer(page, { least: 70, buttons: true })).toBe(height);
    });
  }

  test('each row keeps one button for its actions', async ({ page, gate }) => {
    await gate.open(page);
    const row = page.locator('.project-group .session-row').first();
    const button = row.getByRole('button', { name: /^Actions for / });
    const { width, height } = await button.boundingBox();
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    expect((await page.locator('.project-heading').first().boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await row.locator('.tool-tag').evaluate((node) => getComputedStyle(node).fontSize)).toBe('10px');
    await expect(row.getByRole('button')).toHaveCount(2);
    await button.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Pin', exact: true }).press('Enter');
    const pinned = page.getByRole('region', { name: 'Pinned sessions' });
    await pinned.getByRole('button', { name: /^Actions for / }).press('Enter');
    const unpin = page.getByRole('menuitem', { name: 'Unpin' });
    await expect(unpin).toBeEnabled();
    await unpin.press('Enter');
    await expect(pinned.getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Servers', exact: true })).toBeFocused();
  });

  for (const label of ['Pin', 'Unpin']) {
    test(`${label} in an open menu does what it says after another client was faster`, async ({ page, gate }) => {
      let pinned = label === 'Unpin', reads = 0, key;
      const saves = [];
      await page.route('**/api/monitor', async (route) => {
        const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
        const snapshot = await response.json();
        const connection = snapshot.servers.find((server) => server.sessions.length);
        key ??= JSON.stringify([connection.id, connection.sessions[0].id]);
        await route.fulfill({ response, json: { ...snapshot, pinnedSessions: pinned ? [key] : [] } });
        reads++;
      });
      await page.route('**/api/preferences/pins', async (route) => {
        const save = route.request().postDataJSON();
        saves.push(save.pinned);
        pinned = save.pinned;
        await route.fulfill({ json: { pinnedSessions: pinned ? [key] : [] } });
      });
      await gate.open(page);
      const button = page.locator('.project-group .session-row').first().getByRole('button', { name: /^Actions for / });
      const shortcuts = page.getByRole('region', { name: 'Pinned sessions' }).locator('.session-row');
      await expect(shortcuts).toHaveCount(pinned ? 1 : 0);
      await button.press('Enter');
      const item = page.getByRole('menuitem', { name: label, exact: true });
      await expect(item).toBeVisible();
      pinned = !pinned;
      await expect(shortcuts).toHaveCount(pinned ? 1 : 0, { timeout: 15_000 });
      await item.press('Enter');
      await expect(page.getByRole('menu')).toHaveCount(0);
      const seen = reads;
      await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(seen);
      expect(saves).toEqual([]);
      await expect(shortcuts).toHaveCount(pinned ? 1 : 0);
      // Opened again, the menu offers the opposite and saves it.
      await button.press('Enter');
      await page.getByRole('menuitem', { name: label === 'Pin' ? 'Unpin' : 'Pin', exact: true }).press('Enter');
      await expect.poll(() => saves).toEqual([label === 'Unpin']);
    });
  }
});
