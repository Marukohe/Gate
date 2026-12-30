import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { openTeamAndReload, settingsTab, teamTool } from './team-tools.mjs';

// The two parts of a team's settings, and changes that are not saved yet.
async function setup(page, gate, width = 1440) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Harbor', 'Ship', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer']]
    .map(([handle, role]) => ({ handle, role, duty: `Duty of ${handle}`, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true, handbook: '- Use cents' });
  await gate.open(page);
  await page.setViewportSize({ width, height: 844 });
  await openTeamAndReload(page, gate, id);
  const puts = [];
  page.on('request', (request) => { if (request.method() === 'PUT' && request.url().endsWith(`/teams/${id}`)) puts.push(request.postDataJSON()); });
  return { id, store, puts, form: page.getByRole('form', { name: 'Team settings' }) };
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const teamName = (form) => form.getByLabel('Team name', { exact: true });
const guarded = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
const book = page => page.getByRole('complementary', { name: 'Handbook' });
const selectTeam = async (page, name) => {
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp('^' + name) }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
};
async function leaveTeam(page) {
  await button(page, 'New team').click();
  await expect(page.getByLabel('What does this team do?')).toBeVisible();
}

test('handbook drafts outlive New team, a session, another team and changing panels', async ({ page, gate }) => {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const other = store.createTeam('Lake', 'Test', [{ handle: 'Mira', role: 'lead', duty: '', serverId, cwd: '/repo' }]);
  store.updateTeam(other.id, { paused: true });
  const { puts } = await setup(page, gate);
  const panel = book(page), draft = panel.getByRole('textbox');
  await teamTool(page, 'Handbook');
  await button(panel, 'Edit entry 1').click();
  expect(await guarded(page)).toBe(false);
  await draft.fill('Use dollars');
  await leaveTeam(page);
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveValue('Use dollars');
  expect(await guarded(page)).toBe(true);
  await selectTeam(page, 'Lake');
  await button(panel, 'Add entry').click();
  await draft.fill('Test first');
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveAccessibleName('Entry 1');
  await expect(draft).toHaveValue('Use dollars');
  await draft.press('Escape');
  await expect(draft).toHaveCount(0);
  expect(await guarded(page)).toBe(true);
  await button(panel, 'Edit as text').click();
  await draft.fill('Intro\n- Raw text');
  await page.evaluate(hash => { location.hash = hash; }, '#session/' + serverId + '/native');
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveAccessibleName('Handbook as text');
  await expect(draft).toHaveValue('Intro\n- Raw text');
  await button(panel, 'Close handbook').click();
  await teamTool(page, 'Handbook');
  await expect(draft).toHaveValue('Intro\n- Raw text');
  await teamTool(page, 'Tasks');
  await teamTool(page, 'Handbook');
  await expect(draft).toHaveValue('Intro\n- Raw text');
  await button(panel, 'Cancel').click();
  await selectTeam(page, 'Lake');
  await expect(draft).toHaveAccessibleName('New entry');
  await expect(draft).toHaveValue('Test first');
  await draft.fill('');
  expect(await guarded(page)).toBe(false);
  await leaveTeam(page);
  await selectTeam(page, 'Lake');
  await expect(draft).toHaveCount(0);
  expect(puts).toEqual([]);
});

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

test('handbook saves after navigation match the original entry or keep the conflict and draft', async ({ page, gate }) => {
  const { id, store, puts } = await setup(page, gate);
  const panel = book(page), draft = panel.getByRole('textbox');
  await teamTool(page, 'Handbook');
  await button(panel, 'Edit entry 1').click();
  await draft.fill('Use dollars');
  await leaveTeam(page);
  const inserted = '- First\n- Use cents';
  store.updateTeam(id, { handbook: inserted });
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveValue('Use dollars');
  await button(panel, 'Save').click();
  await expect(button(panel, 'Use dollars')).toBeVisible();
  expect(puts.map(p => p.handbookBefore)).toEqual(['- Use cents', inserted]);
  expect(store.team(id).handbook).toBe('- First\n- Use dollars');
  expect(await guarded(page)).toBe(false);

  await button(panel, 'Edit entry 2').click();
  await draft.fill('Use euros');
  await leaveTeam(page);
  const changed = '- First\n- Use pounds';
  store.updateTeam(id, { handbook: changed });
  await selectTeam(page, 'Harbor');
  await button(panel, 'Save').click();
  await expect(panel.getByRole('alert')).toContainText('Nothing was saved');
  await leaveTeam(page);
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveValue('Use euros');
  await button(panel, 'Edit latest text alongside draft').click();
  await leaveTeam(page);
  expect(await guarded(page)).toBe(true);
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveValue(changed);
  await expect(panel.getByText('Use euros', { exact: true })).toBeVisible();
  expect(store.team(id).handbook).toBe(changed);
  await button(panel, 'Cancel').click();
  expect(await guarded(page)).toBe(false);
});

test('handbook saves stay locked across navigation and failures keep the draft', async ({ page, gate }) => {
  const { id, store, puts } = await setup(page, gate);
  const original = Array.from({ length: 35 }, (_, i) => '- Rule ' + i).join('\n');
  store.updateTeam(id, { handbook: original });
  await page.reload();
  const panel = book(page), draft = panel.getByRole('textbox');
  await teamTool(page, 'Handbook');
  await button(panel, 'Add entry').click();
  await draft.fill('Keep receipts');
  const fail = hold(gate, 'PUT');
  await button(panel, 'Save').click();
  await leaveTeam(page);
  expect(await guarded(page)).toBe(true);
  fail('Could not write');
  await selectTeam(page, 'Harbor');
  await expect(panel.getByRole('alert')).toHaveText('Could not write');
  await expect(draft).toHaveValue('Keep receipts');
  const finish = hold(gate, 'PUT');
  await button(panel, 'Save').click();
  await leaveTeam(page);
  await selectTeam(page, 'Harbor');
  await expect(button(panel, 'Saving…')).toBeDisabled();
  await expect(button(panel, 'Cancel')).toBeDisabled();
  await expect(draft).toBeDisabled();
  await expect(draft).toBeInViewport();
  await leaveTeam(page);
  finish();
  await expect.poll(() => guarded(page)).toBe(false);
  await selectTeam(page, 'Harbor');
  await expect(draft).toHaveCount(0);
  await expect(button(panel, 'Keep receipts')).toBeVisible();
  expect(store.team(id).handbook).toBe(original + '\n- Keep receipts');
  expect(puts).toHaveLength(2);
});

test('confirming a reload away from the handbook drops the in-memory draft', async ({ page, gate }) => {
  await setup(page, gate);
  await teamTool(page, 'Handbook');
  const panel = book(page);
  await button(panel, 'Edit entry 1').click();
  await panel.getByRole('textbox').fill('Never sent');
  await leaveTeam(page);
  expect(await guarded(page)).toBe(true);
  const dialogs = [];
  page.on('dialog', dialog => { dialogs.push(dialog.type()); return dialog.accept(); });
  await page.reload();
  expect(dialogs).toEqual(['beforeunload']);
  await selectTeam(page, 'Harbor');
  await expect(button(panel, 'Use cents')).toBeVisible();
  await expect(panel.getByRole('textbox')).toHaveCount(0);
  expect(await guarded(page)).toBe(false);
});

test('handbook and settings share the unload warning until both are clean or the team is deleted', async ({ page, gate }) => {
  const { form } = await setup(page, gate);
  await teamTool(page, 'Handbook');
  const panel = book(page);
  await button(panel, 'Edit as text').click();
  await panel.getByRole('textbox').fill('Draft');
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Port');
  await button(form, 'Open handbook').click();
  await button(panel, 'Cancel').click();
  expect(await guarded(page)).toBe(true);
  await button(panel, 'Add entry').click();
  await panel.getByRole('textbox').fill('Another');
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Harbor');
  expect(await guarded(page)).toBe(true);
  await button(form, 'Delete team').click();
  const deleteHarbor = page.getByRole('dialog', { name: 'Delete Harbor?' });
  await deleteHarbor.getByRole('button', { name: 'Delete team', exact: true }).click();
  await expect(deleteHarbor).toHaveCount(0);
  await expect(form).toHaveCount(0);
  expect(await guarded(page)).toBe(false);
});

test('Cancel asks before it throws changes away, and closing the tab does too', async ({ page, gate }) => {
  const { puts, form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  // Nothing to lose, nothing to ask.
  await button(form, 'Cancel').click();
  await expect(form).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Port');
  await button(form, 'Cancel').click();
  const discardDialog = page.getByRole('dialog', { name: 'Discard changes?' });
  await expect(discardDialog).toContainText('Your unsaved changes to Harbor will be lost.');
  await expect(discardDialog.getByRole('button', { name: 'Keep editing', exact: true })).toBeFocused();
  await discardDialog.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await expect(discardDialog).toHaveCount(0);
  await expect(teamName(form)).toHaveValue('Port');
  expect(await guarded(page)).toBe(true);
  // Taking a change back leaves nothing to save.
  await teamName(form).fill('Harbor');
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);
  expect(await guarded(page)).toBe(false);
  await teamName(form).fill('Port');
  await button(form, 'Cancel').click();
  await discardDialog.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(form).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Harbor');
  expect(await guarded(page)).toBe(false);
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
  await button(form, 'Delete team').click();
  const deleteDialog = page.getByRole('dialog', { name: 'Delete Harbor?' });
  await expect(deleteDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(form).toBeVisible();
  expect(store.team(id)).toBeTruthy();
  await button(form, 'Delete team').click();
  await deleteDialog.getByRole('button', { name: 'Delete team', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ })).toHaveCount(0);
});

/** Holds the next request of this kind until it is released or answered with an error. */
function hold(gate, method) {
  let go;
  const released = new Promise((resolve) => { go = resolve; });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method !== method || !/^\/teams\/[^/]+$/.test(req.path)) return next();
    gate.native.beforeApi = undefined;
    const error = await released;
    return error ? res.status(500).json({ error }) : next();
  };
  return go;
}

for (const width of [1440, 390]) test(`settings opened again while they are being saved lose nothing at ${width}px`, async ({ page, gate }) => {
  const { id, store, puts, form } = await setup(page, gate, width);
  const goal = form.getByRole('textbox', { name: 'Goal', exact: true });
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Port');
  let release = hold(gate, 'PUT');
  await button(form, 'Save team').click();
  await expect(button(form, 'Saving…')).toBeDisabled();
  await button(page, 'Back to the chat').click();
  await teamTool(page, 'Team settings');
  // What is on its way stays visible, and nothing can be written that the answer would take away.
  await expect(teamName(form)).toHaveValue('Port');
  await expect(goal).toBeDisabled();
  await expect(button(form, 'Saving…')).toBeDisabled();
  await expect(button(form, 'Cancel')).toBeDisabled();
  release();
  await expect(form).toHaveCount(0);
  await expect.poll(() => store.team(id).name).toBe('Port');
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Port');
  await expect(form.getByText('Unsaved changes')).toHaveCount(0);

  // Without the settings on screen the end of a save changes nothing there, and new changes are kept.
  await goal.fill('New goal');
  release = hold(gate, 'PUT');
  await button(form, 'Save team').click();
  await button(page, 'Back to the chat').click();
  release();
  await expect.poll(() => store.team(id).goal).toBe('New goal');
  await expect(async () => {
    await teamTool(page, 'Team settings');
    await expect(goal).toBeEnabled({ timeout: 500 });
  }).toPass();
  await expect(goal).toHaveValue('New goal');
  await goal.fill('Unsaved new goal');
  await page.waitForTimeout(500);
  await expect(goal).toHaveValue('Unsaved new goal');
  await expect(form.getByText('Unsaved changes')).toBeVisible();

  // A failure is told to whoever opens the settings next, with the changes still there.
  release = hold(gate, 'PUT');
  await button(form, 'Save team').click();
  await button(page, 'Back to the chat').click();
  release('The disk is full.');
  await expect(async () => {
    await teamTool(page, 'Team settings');
    await expect(form.getByRole('alert')).toHaveText('The disk is full.', { timeout: 500 });
  }).toPass();
  await expect(goal).toHaveValue('Unsaved new goal');
  await expect(goal).toBeEnabled();
  await button(form, 'Save team').click();
  await expect(form).toHaveCount(0);
  expect(store.team(id)).toMatchObject({ name: 'Port', goal: 'Unsaved new goal' });
  expect(puts).toEqual([{ name: 'Port' }, { goal: 'New goal' }, { goal: 'Unsaved new goal' }, { goal: 'Unsaved new goal' }]);
});

test('a team that is deleted in the background does not close another page', async ({ page, gate }) => {
  const { form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  const release = hold(gate, 'DELETE');
  await button(form, 'Delete team').click();
  const deleteDialog = page.getByRole('dialog', { name: 'Delete Harbor?' });
  await deleteDialog.getByRole('button', { name: 'Delete team', exact: true }).click();
  await expect(deleteDialog.getByRole('button', { name: 'Deleting…', exact: true })).toBeDisabled();
  await page.evaluate(() => { location.hash = '#team/new'; });
  await page.getByLabel('What does this team do?').fill('Another team');
  release();
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ })).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page.getByLabel('What does this team do?')).toHaveValue('Another team');
});

test('changes to the settings stay while the handbook is open beside the chat', async ({ page, gate }) => {
  const { form } = await setup(page, gate);
  await teamTool(page, 'Team settings');
  await teamName(form).fill('Port');
  await expect(button(form, 'Open handbook')).toContainText('1 entry');
  await button(form, 'Open handbook').click();
  await expect(form).toHaveCount(0);
  const panel = page.getByRole('complementary', { name: 'Handbook' });
  await expect(panel).toBeFocused();
  await expect(panel).toContainText('Use cents');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await expect(teamName(form)).toHaveValue('Port');
});

for (const width of [1440, 390]) test(`starting a new session lives in Team settings, asks first, and disables while working at ${width}px`, async ({ page, gate }) => {
  const { id, store, form } = await setup(page, gate, width);
  const serverId = gate.serverUrl.split('/').at(-1);
  const byHandle = Object.fromEntries(store.members(id).map((m) => [m.handle, m]));
  store.saveSession(byHandle.Kai.id, { serverId, cwd: '/repo', sessionId: 'session-kai', told: {} });
  store.saveSession(byHandle.Rae.id, { serverId, cwd: '/repo', sessionId: 'session-rae', told: {} });
  let failRenew = false;
  let renewCalls = 0;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path === `/teams/${id}`) {
      const json = res.json.bind(res);
      res.json = (body) => json({
        ...body,
        activity: [{ memberId: byHandle.Rae.id, taskId: 'task-1', state: 'running', serverId, sessionId: 'session-rae', doing: 'thinking', startedAt: Date.now() - 60_000 }],
      });
    }
    if (req.method === 'POST' && req.path === `/teams/${id}/members/${byHandle.Kai.id}/new-session`) {
      renewCalls++;
      if (failRenew) return res.status(500).json({ error: 'Tool is busy.' });
    }
    next();
  };
  await page.reload();
  await expect(page.getByRole('log', { name: 'Group messages' })).toBeVisible();

  await teamTool(page, 'Team settings');
  await settingsTab(form, 'Members');
  const beside = width > 700;

  // Working member: New session is visible but disabled.
  await form.locator('.team-roster-row').filter({ hasText: 'Rae' }).click();
  const rae = page.getByRole('group', { name: 'Member Rae', exact: true });
  await expect(button(rae, 'New session')).toBeDisabled();
  await expect(rae).toContainText('Available when idle.');
  if (!beside) await button(page, 'Done').click();

  // Idle member: keep an unsaved edit, cancel confirm first, handle failure, then confirm.
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  const kai = page.getByRole('group', { name: 'Member Kai', exact: true });
  await kai.getByLabel('Duty', { exact: true }).fill('Keep this draft');
  await expect(button(kai, 'New session')).toBeEnabled();

  await button(kai, 'New session').click();
  const confirm = page.getByRole('dialog', { name: 'Start a new session for Kai?' });
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(renewCalls).toBe(0);
  expect(store.session(byHandle.Kai.id)?.sessionId).toBe('session-kai');

  failRenew = true;
  const renewButton = button(kai, 'New session');
  await renewButton.focus();
  await page.keyboard.press('Enter');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Start new session', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('Tool is busy.');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(renewButton).toBeFocused();
  expect(store.session(byHandle.Kai.id)?.sessionId).toBe('session-kai');

  failRenew = false;
  await page.keyboard.press('Enter');
  await confirm.getByRole('button', { name: 'Start new session', exact: true }).click();
  const status = kai.getByRole('status');
  await expect(status).toHaveText('New session ready. It starts on the next turn.');
  await expect(status).toBeFocused();
  await expect(button(kai, 'New session')).toHaveCount(0);
  expect(store.session(byHandle.Kai.id)?.sessionId).toBeFalsy();
  await expect(kai.getByLabel('Duty', { exact: true })).toHaveValue('Keep this draft');
  if (!beside) {
    await page.keyboard.press('Escape');
    await expect(form.locator('.team-roster-row').filter({ hasText: 'Kai' })).toBeFocused();
  }
  await expect(form.getByText('Unsaved changes')).toBeVisible();
});

test('unsaved member renames confirm New session with the saved handle and clear only that member', async ({ page, gate }) => {
  const { id, store, form } = await setup(page, gate, 1440);
  const serverId = gate.serverUrl.split('/').at(-1);
  const byHandle = Object.fromEntries(store.members(id).map((m) => [m.handle, m]));
  store.saveSession(byHandle.Kai.id, { serverId, cwd: '/repo', sessionId: 'session-kai', told: {} });
  store.saveSession(byHandle.Rae.id, { serverId, cwd: '/repo', sessionId: 'session-rae', told: {} });
  await page.reload();
  await expect(page.getByRole('log', { name: 'Group messages' })).toBeVisible();

  await teamTool(page, 'Team settings');
  await settingsTab(form, 'Members');

  // Rename Kai -> Former, then Rae -> Kai, without saving.
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  const kaiFields = page.getByRole('group', { name: 'Member Kai', exact: true });
  await kaiFields.getByLabel('Name', { exact: true }).fill('Former');

  await form.locator('.team-roster-row').filter({ hasText: 'Rae' }).click();
  const raeFields = page.getByRole('group', { name: 'Member Rae', exact: true });
  await raeFields.getByLabel('Name', { exact: true }).fill('Kai');

  const renamedRae = page.getByRole('group', { name: 'Member Kai', exact: true });
  await button(renamedRae, 'New session').click();
  const confirm = page.getByRole('dialog', { name: 'Start a new session for Rae?' });
  await expect(confirm).toContainText('Your unsaved draft name is Kai.');
  await confirm.getByRole('button', { name: 'Start new session', exact: true }).click();
  await expect(renamedRae.getByRole('status')).toHaveText('New session ready. It starts on the next turn.');
  expect(store.session(byHandle.Rae.id)?.sessionId).toBeFalsy();
  expect(store.session(byHandle.Kai.id)?.sessionId).toBe('session-kai');
});

for (const width of [1440, 390]) test(`temporary task members can start a new session in Team settings at ${width}px`, async ({ page, gate }) => {
  const { id, store, puts, form } = await setup(page, gate, width);
  const serverId = gate.serverUrl.split('/').at(-1);
  const task = store.createTask(id, 'Check payments', 40);
  const tempIdle = store.addMember(id, { handle: 'TempRev', role: 'reviewer', duty: 'One-off check', serverId, cwd: '/repo' }, task.id);
  const tempBusy = store.addMember(id, { handle: 'TempDev', role: 'developer', duty: 'One-off fix', serverId, cwd: '/repo' }, task.id);
  store.saveSession(tempIdle.id, { serverId, cwd: '/repo', sessionId: 'session-temp-idle', told: {} });
  store.saveSession(tempBusy.id, { serverId, cwd: '/repo', sessionId: 'session-temp-busy', told: {} });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path === `/teams/${id}`) {
      const json = res.json.bind(res);
      res.json = (body) => json({
        ...body,
        activity: [{ memberId: tempBusy.id, taskId: task.id, state: 'running', serverId, sessionId: 'session-temp-busy', doing: 'editing', startedAt: Date.now() - 60_000 }],
      });
    }
    next();
  };
  await page.reload();
  await expect(page.getByRole('log', { name: 'Group messages' })).toBeVisible();

  await teamTool(page, 'Team settings');
  await settingsTab(form, 'Members');
  const tempSection = form.getByRole('region', { name: 'Temporary members', exact: true });
  await expect(tempSection).toBeVisible();

  // Busy temporary member: New session is disabled.
  const busyRow = tempSection.locator(`[data-temp-member="${tempBusy.id}"]`);
  await expect(button(busyRow, 'New session')).toBeDisabled();
  await expect(busyRow).toContainText('Available when idle.');

  // Idle temporary member: asks confirmation, clears session, moves focus to status.
  const idleRow = tempSection.locator(`[data-temp-member="${tempIdle.id}"]`);
  const renewBtn = button(idleRow, 'New session');
  await expect(renewBtn).toBeEnabled();
  await renewBtn.focus();
  await page.keyboard.press('Enter');
  const tempConfirm = page.getByRole('dialog', { name: 'Start a new session for TempRev?' });
  await expect(tempConfirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await tempConfirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(tempConfirm).toHaveCount(0);
  await expect(renewBtn).toBeFocused();
  expect(store.session(tempIdle.id)?.sessionId).toBe('session-temp-idle');

  await page.keyboard.press('Enter');
  await tempConfirm.getByRole('button', { name: 'Start new session', exact: true }).click();
  const status = idleRow.getByRole('status');
  await expect(status).toHaveText('New session ready. It starts on the next turn.');
  await expect(status).toBeFocused();
  expect(store.session(tempIdle.id)?.sessionId).toBeFalsy();
  expect(puts).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
});

for (const width of [1440, 390]) test(`Team settings list temporary members only while their task is unfinished at ${width}px`, async ({ page, gate }) => {
  const { id, store, puts, form } = await setup(page, gate, width);
  const serverId = gate.serverUrl.split('/').at(-1), finishedAt = Date.now();
  const hire = (title, handle, phase) => {
    const task = store.createTask(id, title, 40);
    const member = store.addMember(id, { handle, role: 'reviewer', duty: 'One-off check', serverId, cwd: '/repo' }, task.id);
    store.saveSession(member.id, { serverId, cwd: '/repo', sessionId: `session-${handle}`, told: {} });
    if (phase) store.updateTask(task.id, { phase, finishedAt });
    return { task, member };
  };
  const done = hire('Finished work', 'TempDone', 'done');
  hire('Stopped work', 'TempStop', 'cancelled');
  store.addMessage({ teamId: id, taskId: done.task.id, from: done.member.id, kind: 'message', text: 'Checked the finished work.', payload: {} });
  await page.reload();
  const temps = form.locator('[data-temp-member]'), section = form.getByRole('region', { name: 'Temporary members', exact: true });
  // What Gate sends after a change. Writing straight to the store does not.
  const changed = () => { for (const socket of gate.sockets.clients) socket.send(JSON.stringify({ type: 'team', teamId: id })); };

  // Only finished and stopped tasks: no section at all. The chat keeps their messages.
  await teamTool(page, 'Team settings');
  await settingsTab(form, 'Members');
  await expect(form.getByRole('tab', { name: /^Members/ })).toHaveText('Members3');
  await expect(section).toHaveCount(0);
  await expect(form.getByText('For one task')).toHaveCount(0);

  // The page is open while members join, a task ends and another is reopened.
  const first = hire('Check payments', 'TempOne');
  const second = hire('Check refunds', 'TempTwo');
  changed();
  await expect(temps).toHaveCount(2);
  await expect(temps).toContainText(['TempOne', 'TempTwo']);
  await settingsTab(form, 'General');
  await teamName(form).fill('Port');
  await settingsTab(form, 'Members');
  // A low window, so there is something to scroll.
  await page.setViewportSize({ width, height: 360 });
  const scroller = form.locator('> .overflow-y-auto'), top = () => scroller.evaluate((element) => element.scrollTop);
  await scroller.evaluate((element) => { element.scrollTop = 40; });
  await expect.poll(top).toBe(40);

  store.updateTask(first.task.id, { phase: 'done', finishedAt });
  changed();
  await expect(temps).toHaveCount(1);
  await expect(temps).toContainText('TempTwo');
  expect(await top()).toBe(40);
  store.updateTask(first.task.id, { phase: 'working', finishedAt: null });
  changed();
  await expect(temps).toHaveCount(2);
  await expect(temps.first()).toContainText('TempOne');
  await expect(button(temps.first(), 'New session')).toBeEnabled();
  store.updateTask(first.task.id, { phase: 'done', finishedAt });
  store.updateTask(second.task.id, { phase: 'cancelled', finishedAt });
  changed();
  await expect(section).toHaveCount(0);

  await expect(form.getByText('Unsaved changes')).toBeVisible();
  await settingsTab(form, 'General');
  await expect(teamName(form)).toHaveValue('Port');
  expect(puts).toEqual([]);
  await button(form, 'Cancel').click();
  await page.getByRole('dialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard', exact: true }).click();
  await page.setViewportSize({ width, height: 844 });
  await expect(page.getByRole('log', { name: 'Group messages' })).toContainText('TempDone');
  expect(store.members(id).filter(({ taskId }) => taskId)).toHaveLength(4);
});
