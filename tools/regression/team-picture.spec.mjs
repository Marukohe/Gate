import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const handles = ['Mira', 'Kai', 'Rae', 'Tess', 'June', 'Otto'];
// Everybody has another role, so every figure says whose it is.
const titles = ['Lead', 'UX designer', 'Marketing', 'Researcher', 'Frontend developer', 'Backend developer'];
function create(gate, name, size, { lead = 0, paused = true } = {}) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam(name, 'Ship', handles.slice(0, size)
    .map((handle, index) => ({ handle, role: index === lead ? 'lead' : 'developer', title: index === lead ? 'Lead' : titles[index] === 'Lead' ? 'Developer' : titles[index], duty: '', serverId, cwd: '/repo' })));
  if (paused) store.updateTeam(id, { paused: true });
  const members = Object.fromEntries(store.members(id).map((member) => [member.handle, member.id]));
  return { id, members, say: (from, kind, text, payload = {}) => store.addMessage({ teamId: id, from: members[from] ?? from, kind, text, payload }) };
}
// Changes what the browser receives for the list of teams.
function answer(gate, change) {
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path.endsWith('/teams')) {
      const json = res.json.bind(res);
      res.json = (body) => json({ ...body, teams: body.teams.map(change) });
    }
    next();
  };
}
const row = (page, name) => page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp('^' + name) });
const faces = (page, name) => row(page, name).locator('.team-disc > *');
const figures = (page, name) => faces(page, name).evaluateAll((all) => all.map(({ dataset }) => dataset.figure));
const expectFigures = (page, name, ids) => expect.poll(() => figures(page, name)).toEqual(ids);
const shapes = (entry) => entry.locator('.team-disc').evaluate((disc) => {
  const circle = (element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, r: box.width / 2 };
  };
  return { disc: circle(disc), faces: [...disc.children].map(circle) };
});
const hue = (locator) => locator.evaluate((element) => element.style.getPropertyValue('--team-hue'));

test('team pictures keep one size and line up the names for any number of members', async ({ page, gate }) => {
  for (const size of [1, 2, 3, 4, 6]) create(gate, `Team ${size}`, size, { lead: size === 6 ? 4 : 0 }).say(size > 1 ? 'Kai' : 'Mira', 'message', 'The **page** is ready.');
  create(gate, 'Fresh', 2);
  await page.setViewportSize({ width: 1440, height: 900 });
  await gate.open(page);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width === 390) await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    const boxes = [];
    for (const name of ['Team 1', 'Team 2', 'Team 3', 'Team 4', 'Team 6', 'Fresh']) {
      const entry = row(page, name);
      await expect(entry).toBeVisible();
      const [picture, title, whole] = await Promise.all([entry.locator('.team-picture'), entry.locator('.team-name'), entry].map((part) => part.boundingBox()));
      boxes.push([picture.width, picture.height, picture.x, title.x, whole.height]);
      const { disc, faces } = await shapes(entry);
      expect(faces.length, name).toBe(Math.min(name === 'Fresh' ? 2 : Number(name.at(-1)), 4));
      faces.forEach((face, index) => {
        // Whole circles inside the disc that do not touch. The lead's is the largest.
        expect(Math.hypot(face.x - disc.x, face.y - disc.y) + face.r, name).toBeLessThan(disc.r - 1);
        for (const other of faces.slice(0, index)) {
          expect(Math.hypot(face.x - other.x, face.y - other.y) - face.r - other.r, name).toBeGreaterThan(0.75);
        }
        if (index) expect(face.r, name).toBeLessThan(faces[0].r);
        // Smaller than this, the figures look alike.
        expect(face.r * 2, name).toBeGreaterThan(14);
      });
    }
    for (const box of boxes) box.forEach((value, index) => expect(value).toBeCloseTo(boxes[0][index], 1));
    expect(boxes[0][0]).toBe(boxes[0][1]);
    expect(boxes[0][4]).toBeCloseTo(56, 1);
  }
  await expectFigures(page, 'Team 1', ['lead']);
  await expectFigures(page, 'Team 3', ['lead', 'ux-designer', 'marketing']);
  // The lead first, then the others in their own order.
  await expectFigures(page, 'Team 6', ['lead', 'developer', 'ux-designer', 'marketing']);
  await expect(faces(page, 'Team 6')).toHaveText(['', '', '', '']);
  expect(await faces(page, 'Team 6').evaluateAll((all) => all.every((element) => /\/assets\/[a-z-]+-[^/]+\.svg/.test(getComputedStyle(element).backgroundImage)))).toBe(true);
  // None of these teams was opened.
  await expect(row(page, 'Team 2')).toContainText('Kai: The page is ready.');
  await expect(row(page, 'Fresh')).toContainText('What should the team do?');
});

test('team pictures mark the state in the corner and the row says it in words', async ({ page, gate }) => {
  const names = ['Asking', 'Working', 'Paused', 'Quiet'];
  const teams = Object.fromEntries(names.map((name) => [name, create(gate, name, 4, { paused: name === 'Paused' })]));
  for (const name of names) teams[name].say('Mira', 'message', 'Ready.');
  teams.Asking.say('Mira', 'question', 'Ship it?', { open: true });
  answer(gate, (team) => team.name === 'Working' ? { ...team, running: 2 } : team);
  await gate.open(page);
  for (const [name, dot, words] of [['Asking', 'waiting', '1 question'], ['Working', 'running', '2 working'], ['Paused', '', 'Paused'], ['Quiet', '', '']]) {
    const entry = row(page, name), mark = entry.locator('.team-picture .monitor-dot');
    await expect(entry).toHaveAccessibleName(`${name}${words && ' ' + words}`);
    await expect(mark).toHaveCount(dot ? 1 : 0);
    if (!dot) continue;
    await expect(mark).toHaveClass(new RegExp(`monitor-${dot}`));
    const [picture, spot] = await Promise.all([entry.locator('.team-picture'), mark].map((part) => part.boundingBox()));
    expect(spot.x + spot.width / 2).toBeGreaterThan(picture.x + picture.width * 0.75);
    expect(spot.y + spot.height / 2).toBeGreaterThan(picture.y + picture.height * 0.75);
    // The notch around the dot leaves every member's circle whole.
    for (const face of (await shapes(entry)).faces) expect(Math.hypot(spot.x + spot.width / 2 - face.x, spot.y + spot.height / 2 - face.y) - face.r).toBeGreaterThan(5.5);
    expect(await entry.evaluate((element) => element.getAnimations({ subtree: true }).filter(({ playState }) => playState === 'running').length)).toBe(0);
  }
});

test('team pictures follow joins and departures and keep the chat colours', async ({ page, gate }) => {
  const { id, members, say } = create(gate, 'Crew', 3);
  say('Kai', 'message', 'I am done here.');
  await gate.open(page);
  await expectFigures(page, 'Crew', ['lead', 'ux-designer', 'marketing']);
  const before = await hue(faces(page, 'Crew').nth(2));
  const url = gate.origin + '/api/teams/' + id, serverId = gate.serverUrl.split('/').at(-1);
  const save = async (list) => {
    const response = await page.request.put(url, { headers: { Origin: gate.origin }, data: { members: list.map(([handle, role, title]) => ({ id: members[handle], handle, role, title, duty: '', serverId, cwd: '/repo' })) } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await save([['Mira', 'lead'], ['Rae', 'developer', 'Marketing'], ['Tess', 'tester', '']]);
  await expectFigures(page, 'Crew', ['lead', 'marketing', 'tester']);
  expect(await hue(faces(page, 'Crew').nth(1))).toBe(before);
  await expect(row(page, 'Crew')).toContainText('Kai: I am done here.');
  // The same member has the same colour in the chat.
  say('Rae', 'message', 'Taking over.');
  await row(page, 'Crew').click();
  await expect(page.getByRole('log', { name: 'Group messages' }).getByText('Taking over.')).toBeVisible();
  const chat = page.getByRole('log', { name: 'Group messages' }).locator('article').filter({ hasText: 'Taking over.' }).locator('.team-avatar').first();
  expect(await hue(chat)).toBe(before);
  // Another role is another figure, also here and in the same colour. An own name for a role has the figure of its part in the team.
  await save([['Mira', 'lead'], ['Rae', 'developer', 'Technical writer'], ['Tess', 'tester', 'Poet']]);
  await expectFigures(page, 'Crew', ['lead', 'technical-writer', 'tester']);
  expect(await hue(faces(page, 'Crew').nth(1))).toBe(before);
});

test('a member whose role has no figure keeps the letter', async ({ page, gate }) => {
  create(gate, 'Newer', 3).say('Kai', 'message', 'Ready.');
  answer(gate, (team) => ({ ...team, members: team.members.map((member, index) => index === 1 ? { ...member, role: 'astronaut', title: 'Astronaut' } : member) }));
  await gate.open(page);
  await expect(faces(page, 'Newer')).toHaveText(['', 'K', '']);
  await expect(faces(page, 'Newer').nth(1)).not.toHaveAttribute('data-figure');
});

test('teams from an older server keep the state dot', async ({ page, gate }) => {
  create(gate, 'Legacy', 3, { paused: false }).say('Kai', 'message', 'Ready.');
  answer(gate, ({ members: _members, last: { handle: _handle, ...last }, ...team }) => ({ ...team, last, needsUser: 1 }));
  await gate.open(page);
  const entry = row(page, 'Legacy');
  await expect(entry).toHaveAccessibleName('Legacy 1 question');
  await expect(entry).toContainText('Ready.');
  await expect(entry.locator('.team-picture')).toHaveCount(0);
  await expect(entry.locator('.monitor-dot.monitor-waiting')).toBeVisible();
  // The same row height as with a picture, on both layouts.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await expect(entry).toBeVisible();
    expect((await entry.boundingBox()).height, `${width}`).toBeCloseTo(56, 1);
  }
});
