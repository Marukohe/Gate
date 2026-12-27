import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Decode in the page, as the browser does, so a missing or damaged file fails.
const decode = (page, urls) => page.evaluate((list) => Promise.all(list.map(async (url) => {
  const response = await fetch(url);
  const image = new Image();
  image.src = url;
  await image.decode();
  return { type: response.headers.get('content-type'), size: `${image.naturalWidth}x${image.naturalHeight}` };
})), urls);

const markUrl = (mark) => mark.evaluate((node) => /url\("(.+)"\)/.exec(getComputedStyle(node).backgroundImage)?.[1]);

test('tab, home screen and install icons load before signing in', async ({ page, gate }) => {
  await page.goto(gate.origin);
  await expect(page.getByLabel('Access token', { exact: true })).toBeVisible();
  const links = await page.locator('link[rel="icon"], link[rel="apple-touch-icon"]').evaluateAll((nodes) =>
    nodes.map((node) => ({ rel: node.rel, url: node.href, size: node.getAttribute('sizes') })));
  expect(links.map(({ rel, size }) => `${rel} ${size}`)).toEqual(['icon 16x16', 'icon 32x32', 'icon 48x48', 'apple-touch-icon 180x180']);
  const manifest = await (await page.request.get(gate.origin + '/manifest.webmanifest')).json();
  expect(manifest.name).toBe('Gate');
  expect(manifest.icons.map(({ sizes, purpose }) => `${sizes} ${purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
  const files = [...links, ...manifest.icons.map(({ src, sizes }) => ({ url: gate.origin + src, size: sizes }))];
  expect(await decode(page, files.map(({ url }) => url))).toEqual(files.map(({ size }) => ({ type: 'image/png', size })));
});

test('the Gate mark follows the theme on the login page, in the sidebar and in team chat', async ({ page, gate }) => {
  const request = gate.native.request.bind(gate.native);
  const items = [];
  // A lead that never sends its reply block makes Gate itself write to the group.
  gate.native.request = (method, params) => {
    if (method === 'thread/start') return { thread: { id: 'lead', name: '', cwd: '/repo', updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true } };
    if (params?.threadId !== 'lead') return request(method, params);
    if (method === 'thread/items/list') return { data: [...items].reverse().map((item) => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: items.length ? [{ id: `turn-${items.length}`, status: 'completed' }] : [], nextCursor: null };
    if (method !== 'turn/start') return { thread: { id: 'lead', name: '', cwd: '/repo', updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true } };
    items.push({ id: `user-${items.length}`, type: 'userMessage', content: params.input }, { id: `agent-${items.length}`, type: 'agentMessage', text: 'No block.' });
    return { turn: { id: `turn-${items.length}`, status: 'completed' } };
  };
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(gate.origin);
  const login = page.getByRole('main').locator('.gate-mark');
  await expect(login).toBeVisible();
  const [light] = [await markUrl(login)];
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  const dark = await markUrl(login);
  expect(dark).not.toBe(light);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'Core', goal: 'Ship',
    members: ['lead', 'developer'].map((role) => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })) } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.request.post(`${gate.origin}/api/teams/${id}/messages`, { headers, data: { text: 'Start' } });
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Core/ }).click();
  const avatar = page.getByRole('log', { name: 'Group messages' }).locator('.gate-mark').first();
  await expect(avatar).toBeVisible();
  const dockAvatar = page.getByRole('region', { name: 'Questions needing your answer' }).locator('.gate-mark');
  await expect(dockAvatar).toBeVisible();
  const sidebar = page.getByRole('complementary', { name: 'Sessions', exact: true }).locator('.gate-mark');
  const small = [await markUrl(sidebar), await markUrl(avatar), await markUrl(dockAvatar)];
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  const smallDark = await markUrl(sidebar);
  expect(small[1]).toBe(small[0]);
  expect(small[2]).toBe(small[0]);
  expect(await dockAvatar.evaluate((node) => { const r = node.getBoundingClientRect(); return `${Math.round(r.width)}x${Math.round(r.height)}`; })).toBe('20x20');
  expect(smallDark).not.toBe(small[0]);
  // The full cat is only readable at login size; small marks use its head.
  expect(small[0]).not.toBe(light);
  const sizes = (await decode(page, [light, dark, small[0], smallDark])).map(({ size }) => size);
  expect(sizes).toEqual(['128x128', '128x128', '64x64', '64x64']);
});
