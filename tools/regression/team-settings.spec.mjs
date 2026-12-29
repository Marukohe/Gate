import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { settingsTab, teamTool } from './team-tools.mjs';

// The two parts of a team's settings, and changes that are not saved yet.
async function setup(page, gate, width = 1440) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Harbor', 'Ship', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer']]
    .map(([handle, role]) => ({ handle, role, duty: `Duty of ${handle}`, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true, handbook: 'Use cents' });
  await gate.open(page);
  await page.setViewportSize({ width, height: 844 });
  await page.goto(`${gate.origin}/#team/${id}`);
  await page.reload();
  await expect(page.getByRole('log', { name: 'Group messages' })).toBeVisible();
  const puts = [];
  page.on('request', (request) => { if (request.method() === 'PUT' && request.url().endsWith(`/teams/${id}`)) puts.push(request.postDataJSON()); });
  return { id, store, puts, form: page.getByRole('form', { name: 'Team settings' }) };
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const teamName = (form) => form.getByLabel('Team name', { exact: true });

for (const width of [1440, 1024, 390]) test(`changes to the settings outlive the other part, leaving and another page at ${width}px`, async ({ page, gate }) => {
  const { puts, form } = await setup(page, gate, width);
  const way = width > 700 ? button(page, 'Team settings') : button(page, 'More team actions');
  await teamTool(page, 'Team settings');
  const fits = () => expect.poll(() => page.evaluate(() => [document.documentElement.scrollWidth - innerWidth,
    ...[...document.querySelectorAll('.team-form *')].filter((element) => element.getClientRects().length && element.getBoundingClientRect().right > innerWidth + 0.5).map((element) => element.className)])).toEqual([0]);
  await fits();
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);
  await teamName(form).fill('Port');
  await expect(form.getByText('Unsaved changes')).toBeVisible();
  await settingsTab(form, 'Members');
  await expect(teamName(form)).toHaveCount(0);
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  const beside = await page.locator('.team-roster[data-beside]').count();
  expect(beside).toBe(width > 700 ? 1 : 0);
  const fields = page.getByRole('group', { name: 'Member Kai', exact: true });
  await fields.getByLabel('Duty', { exact: true }).fill('Write the API');
  if (!beside) await button(page, 'Done').click();
  await fits();
  // The arrow keys go from one part to the other.
  await form.getByRole('tab', { name: /^Members/ }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(teamName(form)).toHaveValue('Port');

  // Leaving keeps the changes and says so.
  await button(page, 'Back to the chat').click();
  await expect(form).toHaveCount(0);
  if (width > 700) await expect(button(page, 'Team settings, unsaved changes')).toBeFocused();
  else {
    await expect(way).toBeFocused();
    await way.click();
    await expect(page.getByRole('menuitem', { name: /^Team settings/ })).toHaveText('Team settingsUnsaved');
    await page.keyboard.press('Escape');
  }
  await expect(page.getByRole('heading', { name: 'Harbor', exact: true })).toBeVisible();
  const sidebar = async () => { if (width < 700) await button(page, 'Open sidebar').click(); };
  await sidebar();
  await button(page, 'New team').click();
  await expect(page.getByLabel('What does this team do?')).toBeVisible();
  await sidebar();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ }).click();
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Port');
  await settingsTab(form, 'Members');
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  await expect(fields.getByLabel('Duty', { exact: true })).toHaveValue('Write the API');
  if (!beside) await button(page, 'Done').click();

  await button(form, 'Save team').click();
  await expect(form).toHaveCount(0);
  await expect(way).toBeFocused();
  expect(puts).toHaveLength(1);
  expect(puts[0]).toMatchObject({ name: 'Port' });
  expect(puts[0].members.find(({ handle }) => handle === 'Kai').duty).toBe('Write the API');
  expect(Object.keys(puts[0]).sort()).toEqual(['members', 'name']);
  // The next visit starts from what was saved.
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Port');
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);
});

test('Cancel asks before it throws changes away, and closing the tab does too', async ({ page, gate }) => {
  const { puts, form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  // Nothing to lose, nothing to ask.
  await button(form, 'Cancel').click();
  await expect(form).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Port');
  const said = [];
  let accept = false;
  page.on('dialog', (dialog) => { said.push([dialog.type(), dialog.message()]); return accept ? dialog.accept() : dialog.dismiss(); });
  await button(form, 'Cancel').click();
  expect(said).toEqual([['confirm', 'Discard your changes to Harbor?']]);
  await expect(teamName(form)).toHaveValue('Port');
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await guarded()).toBe(true);
  // Taking a change back leaves nothing to save.
  await teamName(form).fill('Harbor');
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);
  expect(await guarded()).toBe(false);
  await teamName(form).fill('Port');
  accept = true;
  await button(form, 'Cancel').click();
  await expect(form).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Harbor');
  expect(await guarded()).toBe(false);
  expect(puts).toEqual([]);
});

test('saving leads to what is missing, in whichever part it is', async ({ page, gate }) => {
  const { puts, form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  await teamName(form).fill(' ');
  await settingsTab(form, 'Members');
  await button(form, 'Save team').click();
  await expect(form.getByRole('alert')).toHaveText('Give the team a name.');
  await expect(teamName(form)).toBeFocused();
  await teamName(form).fill('Harbor');
  await settingsTab(form, 'Members');
  await form.locator('.team-roster-row').filter({ hasText: 'Rae' }).click();
  await form.getByLabel('Working directory').fill('');
  await settingsTab(form, 'General');
  await button(form, 'Save team').click();
  await expect(form.getByRole('alert')).toHaveText('Rae: Needs a working directory');
  await expect(form.getByRole('group', { name: 'Member Rae' })).toBeVisible();
  expect(puts).toEqual([]);
});

test('deleting a team is at the end of General and asks first', async ({ page, gate }) => {
  const { id, store, form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  page.once('dialog', (dialog) => dialog.dismiss());
  await button(form, 'Delete team').click();
  await expect(form).toBeVisible();
  expect(store.team(id)).toBeTruthy();
  page.once('dialog', (dialog) => { expect(dialog.message()).toContain('Delete Harbor'); return dialog.accept(); });
  await button(form, 'Delete team').click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ })).toHaveCount(0);
});
