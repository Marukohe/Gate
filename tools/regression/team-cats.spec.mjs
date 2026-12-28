import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Every member has the cat of its role, on its own colour.
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const face = (page, text) => chat(page).locator('article').filter({ hasText: text }).locator('.team-avatar').first();
async function crew(page, gate, entries) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Cats', 'Draw', entries.map(([handle, role, title]) => ({ handle, role, title, duty: '', serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const members = Object.fromEntries(store.members(id).map((member) => [member.handle, member.id]));
  const say = (from, text, kind = 'message', more = {}) => store.addMessage({ teamId: id, from: members[from] ?? from, kind, text, payload: {}, ...more });
  const save = async (list) => {
    const response = await page.request.put(`${gate.origin}/api/teams/${id}`, { headers: { Origin: gate.origin },
      data: { members: list.map(([handle, role, title]) => ({ id: members[handle], handle, role, title, duty: '', serverId, cwd: '/repo' })) } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const open = async () => {
    await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Cats/ }).click();
    await expect(chat(page)).toBeVisible();
  };
  return { id, store, members, say, save, open };
}
const urlOf = (locator) => locator.evaluate((element) => /url\("(.+)"\)/.exec(getComputedStyle(element).backgroundImage)?.[1]);
// Whether the browser can draw the file behind an avatar.
const drawn = (page, url) => page.evaluate(async (src) => {
  const image = new Image(); image.src = src; await image.decode(); return image.naturalWidth > 0;
}, url);

test('every role preset has its own cat in the chat and in the list of roles', async ({ page, gate }) => {
  await gate.open(page);
  const { roles } = await (await page.request.get(`${gate.origin}/api/teams`)).json();
  expect(roles).toHaveLength(12);
  const team = await crew(page, gate, roles.map(({ role, title }, index) => [`M${index}`, role, title]));
  roles.forEach((_, index) => team.say(`M${index}`, `Hello from ${index}.`));
  await team.open();
  const seen = new Set();
  for (const [index, { id }] of roles.entries()) {
    const avatar = face(page, `Hello from ${index}.`);
    await avatar.scrollIntoViewIfNeeded();
    await expect(avatar).toHaveAttribute('data-cat', id);
    await expect(avatar).toHaveText('');
    const url = await urlOf(avatar);
    expect(new URL(url).pathname).toMatch(new RegExp(`/assets/${id}-[^/]+\\.svg$`));
    expect(await drawn(page, url), id).toBe(true);
    seen.add(url);
  }
  expect(seen.size).toBe(12);
  // The sidebar's picture shows the same cats.
  await expect(page.getByRole('navigation', { name: 'Teams' }).locator('.team-disc > [data-cat]')).toHaveCount(4);

  await page.getByRole('button', { name: /^Members/ }).click();
  await page.getByRole('button', { name: 'Team settings', exact: true }).first().click();
  await page.getByRole('form', { name: 'Team settings' }).getByRole('button', { name: /^Role: / }).first().click();
  const dialog = page.getByRole('dialog', { name: /^Role for / });
  await expect(dialog.locator('.team-avatar')).toHaveCount(12);
  expect(new Set(await dialog.locator('.team-avatar').evaluateAll((all) => all.map(({ dataset }) => dataset.cat)))).toEqual(new Set(roles.map(({ id }) => id)));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
});

test('own role names and members from before the presets have the cat of their part in the team', async ({ page, gate }) => {
  const team = await crew(page, gate, [['Ann', 'lead'], ['Ben', 'developer', 'Poet'], ['Cat', 'reviewer', 'Data analyst'], ['Dan', 'tester'], ['Eve', 'developer', 'ux DESIGNER']]);
  for (const name of ['Ann', 'Ben', 'Cat', 'Dan', 'Eve']) team.say(name, `This is ${name}.`);
  await gate.open(page); await team.open();
  for (const [name, cat] of [['Ann', 'lead'], ['Ben', 'developer'], ['Cat', 'reviewer'], ['Dan', 'tester'], ['Eve', 'ux-designer']])
    await expect(face(page, `This is ${name}.`)).toHaveAttribute('data-cat', cat);
  // Another role shows on the messages that are already there, and the colour stays.
  const hue = () => face(page, 'This is Ben.').evaluate((element) => element.style.getPropertyValue('--team-hue'));
  const before = await hue();
  await team.save([['Ann', 'lead'], ['Ben', 'developer', 'Marketing'], ['Cat', 'reviewer', 'Data analyst'], ['Dan', 'tester'], ['Eve', 'developer', 'UX designer']]);
  await expect(face(page, 'This is Ben.')).toHaveAttribute('data-cat', 'marketing');
  expect(await hue()).toBe(before);
});

test('a long chat loads each picture once and keeps small avatars to the head', async ({ page, gate }) => {
  const team = await crew(page, gate, [['Ann', 'lead'], ['Ben', 'developer', 'Mobile developer'], ['Cat', 'reviewer']]);
  const task = team.store.createTask(team.id, 'Pictures', 40);
  const { id: itemId } = team.store.addItem(task.id, { key: 'a', title: 'Draw', detail: '', assigneeId: team.members.Ben, after: [], review: true, files: false });
  for (let index = 0; index < 60; index++) team.say(['Ann', 'Ben', 'Cat'][index % 3], `Note ${index}.`);
  team.say('gate', 'Draw', 'handoff', { to: team.members.Ben, itemId, taskId: task.id });
  team.say('Ben', 'All drawn.', 'done', { to: team.members.Cat, itemId, taskId: task.id });
  team.say('Cat', 'Fine.', 'approve', { to: team.members.Ben, itemId, taskId: task.id });
  await gate.open(page);
  expect((await page.request.put(`${gate.origin}/api/preferences/simple-mode`, { headers: { Origin: gate.origin }, data: { enabled: true } })).ok()).toBe(true);
  // The sidebar and what it reads ahead come first: a head and a whole cat for each member. A reload may ask for them again.
  const pictures = () => gate.native.assets.filter((path) => path.endsWith('.svg'));
  await expect.poll(() => new Set(pictures()).size).toBe(6);
  gate.native.assets.length = 0;
  await page.reload(); await team.open();
  const line = chat(page).locator('article[data-line] .team-avatar').first();
  await expect(line).toHaveAttribute('data-cat', /./);
  expect(await urlOf(line)).toContain('-head-');
  await expect(face(page, 'Note 59.')).toHaveAttribute('data-cat', 'reviewer');
  expect(await urlOf(face(page, 'Note 59.'))).not.toContain('-head-');
  const log = chat(page);
  await log.hover();
  for (let step = 0; step < 12; step++) { await page.mouse.wheel(0, -500); await page.waitForTimeout(30); }
  // However many messages show them, the browser gets each picture once at most.
  expect(new Set(pictures()).size).toBe(pictures().length);
  // The drawing is never part of the page.
  expect(await log.evaluate((element) => element.innerHTML.includes('data:image/svg'))).toBe(false);
});
