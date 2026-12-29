import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Every member has the robot of its role, on its own colour.
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const face = (page, text) => chat(page).locator('article').filter({ hasText: text }).locator('.team-avatar').first();
async function crew(page, gate, entries) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Crew', 'Draw', entries.map(([handle, role, title, duty = '']) => ({ handle, role, title, duty, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const members = Object.fromEntries(store.members(id).map((member) => [member.handle, member.id]));
  const say = (from, text, kind = 'message', more = {}) => store.addMessage({ teamId: id, from: members[from] ?? from, kind, text, payload: {}, ...more });
  const save = async (list) => {
    const response = await page.request.put(`${gate.origin}/api/teams/${id}`, { headers: { Origin: gate.origin },
      data: { members: list.map(([handle, role, title]) => ({ id: members[handle], handle, role, title, duty: '', serverId, cwd: '/repo' })) } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const open = async () => {
    await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Crew/ }).click();
    await expect(chat(page)).toBeVisible();
  };
  return { id, store, members, say, save, open };
}
const urlOf = (locator) => locator.evaluate((element) => /url\("(.+)"\)/.exec(getComputedStyle(element).backgroundImage)?.[1]);
// Whether the browser can draw the file behind an avatar.
const drawn = (page, url) => page.evaluate(async (src) => {
  const image = new Image(); image.src = src; await image.decode(); return image.naturalWidth > 0;
}, url);

// Phones and desktops each have a preset of their own. A Gate that still offers the common one for phones is brought up to date.
const platforms = [['ios-developer', 'iOS developer'], ['android-developer', 'Android developer'], ['macos-developer', 'macOS developer'], ['windows-developer', 'Windows developer']];
function offerPlatforms(gate) {
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path.endsWith('/teams')) {
      const json = res.json.bind(res);
      res.json = (body) => json(body.roles?.some(({ id }) => id === 'mobile-developer') ? { ...body, roles: body.roles.flatMap((role) => role.id !== 'mobile-developer' ? [role]
        : platforms.map(([id, title]) => ({ ...role, id, title, handle: id.split('-')[0], duty: `Build ${title} apps`, description: `Focuses on ${title} work.` }))) } : body);
    }
    next();
  };
}

test('every role preset has its own figure in the chat and in the list of roles', async ({ page, gate }) => {
  offerPlatforms(gate);
  await gate.open(page);
  const { roles } = await (await page.request.get(`${gate.origin}/api/teams`)).json();
  expect(roles).toHaveLength(15);
  expect(roles.map(({ id }) => id)).toEqual(expect.arrayContaining(platforms.map(([id]) => id)));
  const team = await crew(page, gate, roles.map(({ role, title }, index) => [`M${index}`, role, title]));
  roles.forEach((_, index) => team.say(`M${index}`, `Hello from ${index}.`));
  // Writing straight to the store emits no WebSocket team event, and an empty team list does not poll.
  await page.reload();
  await team.open();
  const seen = new Set();
  for (const [index, { id }] of roles.entries()) {
    const avatar = face(page, `Hello from ${index}.`);
    await avatar.scrollIntoViewIfNeeded();
    await expect(avatar).toHaveAttribute('data-figure', id);
    await expect(avatar).toHaveText('');
    const url = await urlOf(avatar);
    expect(new URL(url).pathname).toMatch(new RegExp(`/assets/${id}-[^/]+\\.svg$`));
    expect(await drawn(page, url), id).toBe(true);
    seen.add(url);
  }
  expect(seen.size).toBe(15);
  // The sidebar's picture shows the same figures.
  await expect(page.getByRole('navigation', { name: 'Teams' }).locator('.team-disc > [data-figure]')).toHaveCount(4);

  await page.getByRole('button', { name: /^Members/ }).click();
  await page.getByRole('button', { name: 'Team settings', exact: true }).first().click();
  await page.getByRole('tab', { name: /^Members/ }).click();
  await page.getByRole('form', { name: 'Team settings' }).getByRole('button', { name: /^Role: / }).first().click();
  const dialog = page.getByRole('dialog', { name: /^Role for / });
  await expect(dialog.locator('.team-avatar')).toHaveCount(15);
  expect(new Set(await dialog.locator('.team-avatar').evaluateAll((all) => all.map(({ dataset }) => dataset.figure)))).toEqual(new Set(roles.map(({ id }) => id)));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
});

test('own role names and members from before the presets have the figure of their part in the team', async ({ page, gate }) => {
  const team = await crew(page, gate, [['Ann', 'lead'], ['Ben', 'developer', 'Poet'], ['Cat', 'reviewer', 'Data analyst'], ['Dan', 'tester'], ['Eve', 'developer', 'ux DESIGNER']]);
  for (const name of ['Ann', 'Ben', 'Cat', 'Dan', 'Eve']) team.say(name, `This is ${name}.`);
  await gate.open(page); await team.open();
  for (const [name, figure] of [['Ann', 'lead'], ['Ben', 'developer'], ['Cat', 'reviewer'], ['Dan', 'tester'], ['Eve', 'ux-designer']])
    await expect(face(page, `This is ${name}.`)).toHaveAttribute('data-figure', figure);
  // Another role shows on the messages that are already there, and the colour stays.
  const hue = () => face(page, 'This is Ben.').evaluate((element) => element.style.getPropertyValue('--team-hue'));
  const before = await hue();
  await team.save([['Ann', 'lead'], ['Ben', 'developer', 'Marketing'], ['Cat', 'reviewer', 'Data analyst'], ['Dan', 'tester'], ['Eve', 'developer', 'UX designer']]);
  await expect(face(page, 'This is Ben.')).toHaveAttribute('data-figure', 'marketing');
  expect(await hue()).toBe(before);
});

test('a member whose role is no longer offered keeps it and its figure until the user picks another', async ({ page, gate }) => {
  offerPlatforms(gate);
  const duty = 'Build native mobile interfaces, client networking, and simulator or device checks';
  const team = await crew(page, gate, [['Ann', 'lead'], ['Moe', 'developer', 'Mobile developer', duty]]);
  team.say('Moe', 'This is Moe.');
  await gate.open(page); await team.open();
  await expect(face(page, 'This is Moe.')).toHaveAttribute('data-figure', 'mobile-developer');
  const settings = page.getByRole('form', { name: 'Team settings' }), row = settings.locator('.team-roster-row').filter({ hasText: 'Moe' });
  const open = async () => {
    if (!await page.getByRole('button', { name: 'Team settings', exact: true }).first().isVisible()) await page.getByRole('button', { name: /^Members/ }).click();
    await page.getByRole('button', { name: 'Team settings', exact: true }).first().click();
    await settings.getByRole('tab', { name: /^Members/ }).click();
    await row.click();
  };
  await open();
  await expect(row.locator('.team-avatar')).toHaveAttribute('data-figure', 'mobile-developer');
  await expect(settings.getByRole('button', { name: 'Role: Mobile developer' })).toBeVisible();
  // Saving something else leaves the role as it is.
  await settings.getByRole('textbox', { name: 'Name', exact: true }).last().fill('Moe2');
  await settings.getByRole('button', { name: /^Save/ }).click();
  await expect.poll(() => team.store.members(team.id).find(({ id }) => id === team.members.Moe)).toMatchObject({ handle: 'Moe2', title: 'Mobile developer', duty });
  await open();
  await settings.getByRole('button', { name: 'Role: Mobile developer' }).click();
  const dialog = page.getByRole('dialog', { name: /^Role for / });
  await expect(dialog.getByRole('button', { name: /^Mobile developer/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: /^iOS developer/ }).click();
  await expect(row.locator('.team-avatar')).toHaveAttribute('data-figure', 'ios-developer');
  // The duty came with the old role, so it goes with it.
  await expect(settings.getByRole('textbox', { name: /^Duty/ })).not.toHaveValue(duty);
});

test('a long chat loads each picture once, whatever its size', async ({ page, gate }) => {
  const team = await crew(page, gate, [['Ann', 'lead'], ['Ben', 'developer', 'Mobile developer'], ['Cat', 'reviewer']]);
  const task = team.store.createTask(team.id, 'Pictures', 40);
  const { id: itemId } = team.store.addItem(task.id, { key: 'a', title: 'Draw', detail: '', assigneeId: team.members.Ben, after: [], review: true, files: false });
  for (let index = 0; index < 60; index++) team.say(['Ann', 'Ben', 'Cat'][index % 3], `Note ${index}.`);
  team.say('gate', 'Draw', 'handoff', { to: team.members.Ben, itemId, taskId: task.id });
  team.say('Ben', 'All drawn.', 'done', { to: team.members.Cat, itemId, taskId: task.id });
  team.say('Cat', 'Fine.', 'approve', { to: team.members.Ben, itemId, taskId: task.id });
  await gate.open(page);
  expect((await page.request.put(`${gate.origin}/api/preferences/simple-mode`, { headers: { Origin: gate.origin }, data: { enabled: true } })).ok()).toBe(true);
  // The sidebar and what it reads ahead come first: one for each member. A reload may ask for them again.
  const pictures = () => gate.native.assets.filter((path) => path.endsWith('.svg'));
  await expect.poll(() => new Set(pictures()).size).toBe(3);
  gate.native.assets.length = 0;
  await page.reload(); await team.open();
  const line = chat(page).locator('article[data-line] .team-avatar').first();
  await expect(line).toHaveAttribute('data-figure', /./);
  await expect(face(page, 'Note 59.')).toHaveAttribute('data-figure', 'reviewer');
  // The small faces of a line use the same file as the messages.
  const urls = (locator) => locator.evaluateAll((all) => all.map((element) => [element.dataset.figure, getComputedStyle(element).backgroundImage]));
  const inMessages = new Map(await urls(chat(page).locator('article:not([data-line]) .team-avatar')));
  for (const [figure, image] of await urls(chat(page).locator('article[data-line] .team-avatar'))) expect(image).toBe(inMessages.get(figure));
  const log = chat(page);
  await log.hover();
  for (let step = 0; step < 12; step++) { await page.mouse.wheel(0, -500); await page.waitForTimeout(30); }
  // However many messages show them, the browser gets each picture once at most.
  expect(new Set(pictures()).size).toBe(pictures().length);
  // The drawing is never part of the page.
  expect(await log.evaluate((element) => element.innerHTML.includes('data:image/svg'))).toBe(false);
});

test('members with the same role share the picture and differ by the ground, in the chat and in the team picture', async ({ page, gate }) => {
  const team = await crew(page, gate, [['Ann', 'lead'], ...Array.from({ length: 9 }, (_, index) => [`M${index}`, 'developer', 'Backend developer'])]);
  for (const name of Object.keys(team.members)) team.say(name, `This is ${name}.`);
  await gate.open(page); await team.open();
  const look = (locator) => locator.evaluateAll((all) => all.map((element) => { const style = getComputedStyle(element); return [style.backgroundImage, style.backgroundColor]; }));
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/);
    const faces = await look(chat(page).locator('article .team-avatar'));
    expect(faces).toHaveLength(10);
    expect(new Set(faces.slice(1).map(([image]) => image)).size).toBe(1);
    expect(new Set(faces.map(([, ground]) => ground)).size).toBe(10);
    expect(await look(page.getByRole('navigation', { name: 'Teams' }).locator('.team-disc > .team-avatar'))).toEqual(faces.slice(0, 4));
  }
});
