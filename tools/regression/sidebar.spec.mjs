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

  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^All servers/ })).toBeVisible();
  await page.getByRole('menuitem', { name: /^Production/ }).click();
  await expect(page.locator('.server-group')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Servers, showing Production/ })).toBeVisible();

  const list = page.getByRole('navigation', { name: 'Server sessions' });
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
  await expect(peer.getByRole('button', { name: /^Expand Production/ }).getByText('running', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Expand all servers' }).click();
  await expect(peer.getByRole('button', { name: /^Collapse Production/ })).toBeVisible();
});
