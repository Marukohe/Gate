import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { openTeamAndReload, settingsTab, teamTool } from './team-tools.mjs';

// What a role brings is shown above the member's own duty, which only adds to it.
test.use({ withClaude: true, withSuggestions: true });

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const rowOf = (page, name) => page.locator('.team-roster-row').filter({ has: page.locator('strong').getByText(name, { exact: true }) });
const dutyOf = (fields) => fields.getByLabel('Duty', { exact: true });
const brought = (fields) => fields.locator('.team-duty > p');
async function member(page, name) {
  const row = rowOf(page, name);
  if (await row.getAttribute('aria-current') !== 'true') await row.click();
  return page.getByRole('group', { name: `Member ${name}`, exact: true });
}
async function pickRole(page, fields, to) {
  await fields.getByRole('button', { name: /^Role: / }).click();
  const dialog = page.getByRole('dialog', { name: /^Role for / });
  await expect(dialog.getByText(/^The duty/)).toHaveCount(0);
  await dialog.getByRole('button', { name: new RegExp(`^${to}`) }).first().click();
  await expect(dialog).toHaveCount(0);
}
const presetsOf = async (page) => Object.fromEntries((await page.evaluate(async () => (await fetch('/api/teams')).json())).roles.map((role) => [role.title, role.duty]));
/** A Gate from before it added the duty of the preset. */
const older = (gate) => { gate.native.beforeApi = (req, res, next) => {
  const json = res.json.bind(res);
  if (req.path === '/teams' && req.method === 'GET') res.json = ({ presetDuty: _presetDuty, ...body }) => json(body);
  next();
}; };
const people = [['lead', 'Kim', ''], ['ios-developer', 'ivy', ''], ['android-developer', 'andy', 'Only the widget'], ['macos-developer', 'mac', ''], ['release-engineer', 'rel', ''], ['marketing', 'mark', '']];
async function suggest(page, gate) {
  gate.native.suggest = async (_serverId, prompt) => {
    const { repositories: [{ id }] } = JSON.parse(prompt.slice(prompt.lastIndexOf('\n{') + 1));
    return JSON.stringify({ name: 'Apps', projects: [{ id, reason: 'The app' }], members: people.map(([preset, handle, duty]) => ({ preset, handle, project: id, tool: 'claude', duty, reason: `Why ${handle}` })) });
  };
  await gate.open(page);
  await button(page, 'New team').click();
  await page.getByLabel('What does this team do?').fill('Build our apps');
  await button(page, 'Suggest a team').click();
  await expect(page.getByRole('heading', { name: 'Review your team' })).toBeVisible();
}
async function harbor(page, gate, members) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Harbor', 'Ship', members.map(([handle, role, title, duty]) => ({ handle, role, title, duty, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  await openTeamAndReload(page, gate, id);
  const form = page.getByRole('form', { name: 'Team settings' });
  return { form, saved: () => store.members(id).map(({ handle, title, duty }) => [handle, title, duty]),
    settings: async () => { await teamTool(page, 'Team settings'); await settingsTab(form, 'Members'); } };
}

test('a new team shows what each role brings and asks for a duty only where there is none', async ({ page, gate }) => {
  await suggest(page, gate);
  const presets = await presetsOf(page);
  for (const [id, handle] of people) await expect(rowOf(page, handle).locator('.team-avatar')).toHaveAttribute('data-figure', id);

  let fields = await member(page, 'ivy');
  await expect(brought(fields)).toHaveText(`iOS developer ${presets['iOS developer']}`);
  await expect(dutyOf(fields)).toHaveValue('');
  await expect(dutyOf(fields)).toHaveAttribute('placeholder', 'What this member does in this team (optional)');
  await expect(dutyOf(fields)).toHaveAccessibleDescription(`iOS developer ${presets['iOS developer']}`);
  await expect(fields.getByRole('button', { name: /^Role: / })).toHaveAccessibleDescription(`iOS developer ${presets['iOS developer']}`);
  await pickRole(page, fields, 'Marketing');
  await expect(brought(fields)).toHaveText(`Marketing ${presets.Marketing}`);
  await expect(dutyOf(fields)).toHaveValue('');
  await expect(rowOf(page, 'ivy').locator('.team-avatar')).toHaveAttribute('data-figure', 'marketing');

  fields = await member(page, 'andy');
  await pickRole(page, fields, 'Windows developer');
  await expect(dutyOf(fields)).toHaveValue('Only the widget');
  await expect(brought(fields)).toContainText(presets['Windows developer']);
  await expect(fields.getByText('Your own duty stayed.')).toHaveCount(0);

  // An own role starts with the duty that is there. Without one the member is not complete.
  await fields.getByRole('button', { name: /^Role: / }).click();
  await button(page.getByRole('dialog'), 'Write your own role').click();
  const own = page.getByRole('dialog', { name: 'Write your own role' });
  await expect(dutyOf(own)).toHaveValue('Only the widget');
  await own.getByLabel('Role', { exact: true }).fill('Widget maker');
  await button(own, 'Use this role').click();
  await expect(brought(fields)).toHaveCount(0);
  await expect(dutyOf(fields)).toHaveAttribute('placeholder', 'What this member does in this team (required)');
  await expect(button(page, 'Create team')).toBeEnabled();
  await dutyOf(fields).fill(' ');
  await expect(dutyOf(fields)).toHaveAttribute('aria-invalid', 'true');
  await expect(rowOf(page, 'andy')).toContainText('Needs a duty');
  await expect(page.getByText('andy: Needs a duty', { exact: true })).toBeVisible();
  await expect(button(page, 'Create team')).toBeDisabled();
  await dutyOf(fields).fill('Widgets');
  await expect(dutyOf(fields)).not.toHaveAttribute('aria-invalid');

  await button(page, 'Add member').click();
  await page.getByRole('dialog', { name: 'Add a member' }).getByRole('button', { name: /^Researcher/ }).click();
  await expect(dutyOf(await member(page, 'researcher'))).toHaveValue('');
  // Nothing to say takes no line.
  await expect(rowOf(page, 'researcher').locator('.line-clamp-2')).toHaveCount(0);

  const sent = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/teams');
  await button(page, 'Create team').click();
  expect((await sent).postDataJSON().members.map(({ handle, title, duty }) => [handle, title, duty])).toEqual([['Kim', 'Lead', ''], ['ivy', 'Marketing', ''], ['andy', 'Widget maker', 'Widgets'],
    ['mac', 'macOS developer', ''], ['rel', 'Release engineer', ''], ['mark', 'Marketing', ''], ['researcher', 'Researcher', '']]);
  await expect(page.getByRole('textbox', { name: 'Message the team' })).toBeVisible();
});

test('settings hide a copied preset without changing it and leave old members without a duty alone', async ({ page, gate }) => {
  await gate.open(page);
  const presets = await presetsOf(page), retired = 'Build native mobile interfaces, client networking, and simulator or device checks';
  const start = [['Ann', 'lead', 'Lead', presets.Lead], ['Ben', 'developer', 'Marketing', presets.Marketing], ['Moe', 'developer', 'Mobile developer', retired], ['Poe', 'developer', 'Poet', ''], ['Dee', 'developer', undefined, 'Mine']];
  const { form, saved, settings } = await harbor(page, gate, start), before = saved();

  // The list of names behind @ does not repeat the preset either.
  await page.getByRole('textbox', { name: 'Message the team' }).fill('@');
  await expect(page.getByRole('option', { name: 'Ben' })).toHaveText(/Marketing$/);
  await expect(page.getByRole('option', { name: 'Dee' })).toContainText('Developer · Mine');
  await page.getByRole('textbox', { name: 'Message the team' }).fill('');

  await settings();
  let fields = await member(page, 'Moe');
  await expect(brought(fields)).toHaveText(`Mobile developer ${retired}`);
  await expect(dutyOf(fields)).toHaveValue('');
  await expect(brought(await member(page, 'Dee'))).toHaveText(`Developer ${presets.Developer}`);
  // Looking at a member without a duty changes nothing and asks for nothing.
  fields = await member(page, 'Poe');
  await expect(dutyOf(fields)).not.toHaveAttribute('aria-invalid');
  await expect(form.getByText('Needs a duty')).toHaveCount(0);
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);
  fields = await member(page, 'Ben');
  await expect(dutyOf(fields)).toHaveValue('');
  await fields.getByLabel('Name', { exact: true }).fill('Bea');
  await button(form, 'Save team').click();
  await expect(form).toHaveCount(0);
  expect(saved()).toEqual(before.map(([handle, ...rest]) => [handle === 'Ben' ? 'Bea' : handle, ...rest]));

  // Once it is changed, the member needs a duty, and saving leads there.
  await settings();
  await (await member(page, 'Poe')).getByLabel('Name', { exact: true }).fill('Poppy');
  await expect(rowOf(page, 'Poppy')).toContainText('Needs a duty');
  fields = await member(page, 'Bea');
  await pickRole(page, fields, 'Tester');
  await expect(dutyOf(fields)).toHaveValue('');
  await button(form, 'Save team').click();
  await expect(form.getByRole('alert')).toHaveText('Poppy: Needs a duty');
  await dutyOf(page.getByRole('group', { name: 'Member Poppy', exact: true })).fill('Rhyme');
  await button(form, 'Save team').click();
  await expect(form).toHaveCount(0);
  expect(saved().slice(1, 4)).toEqual([['Bea', 'Tester', ''], ['Moe', 'Mobile developer', retired], ['Poppy', 'Poet', 'Rhyme']]);
});

test('a Gate that does not add the preset keeps the duty of the preset in the field', async ({ page, gate }) => {
  older(gate);
  await suggest(page, gate);
  const presets = await presetsOf(page), fields = await member(page, 'mac');
  await fields.getByRole('button', { name: /^Role: / }).click();
  const dialog = page.getByRole('dialog', { name: 'Role for mac' });
  await expect(dialog.getByText('The duty changes with the role.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: /^UX designer/ }).click();
  await expect(dutyOf(fields)).toHaveValue(presets['UX designer']);
  await expect(brought(fields)).toHaveCount(0);
  await dutyOf(fields).fill('Draw the checkout');
  await fields.getByRole('button', { name: /^Role: / }).click();
  await dialog.getByRole('button', { name: /^Marketing/ }).click();
  await expect(dutyOf(fields)).toHaveValue('Draw the checkout');
  await button(fields, 'Use the Marketing preset').click();
  await expect(dutyOf(fields)).toHaveValue(presets.Marketing);
  await expect(fields.getByText('Your own duty stayed.')).toHaveCount(0);
  await button(page, 'Add member').click();
  await page.getByRole('dialog', { name: 'Add a member' }).getByRole('button', { name: /^Researcher/ }).click();
  await expect(dutyOf(await member(page, 'researcher'))).toHaveValue(presets.Researcher);
});

for (const size of ['100%', '200%']) test(`the duty fits a phone with text at ${size}`, async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gate.open(page);
  const { settings } = await harbor(page, gate, [['Ann', 'lead', 'Lead', ''], ['Ben', 'developer', 'Release engineer', 'Every Wednesday']]);
  await page.evaluate((value) => { document.documentElement.style.fontSize = value; }, size);
  await settings();
  await rowOf(page, 'Ben').click();
  const sheet = page.getByRole('dialog', { name: 'Ben' }), frame = sheet.locator('.team-duty');
  await dutyOf(sheet).focus();
  const boxes = await frame.evaluate((element) => {
    const at = (node) => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom }; };
    return { frame: at(element), text: at(element.querySelector('p')), input: at(element.querySelector('textarea')), wide: element.scrollWidth - element.clientWidth, ring: getComputedStyle(element).outlineStyle, inner: getComputedStyle(element.querySelector('textarea')).outlineStyle };
  });
  expect(boxes.wide).toBeLessThanOrEqual(0);
  expect(boxes.frame.right).toBeLessThanOrEqual(390);
  expect(boxes.input.top).toBeGreaterThanOrEqual(boxes.text.bottom - 0.5);
  expect([boxes.ring, boxes.inner]).toEqual(['solid', 'none']);
});
