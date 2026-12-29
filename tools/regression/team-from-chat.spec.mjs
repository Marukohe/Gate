import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// A conversation starts a team and leads it. Requests, checks and the binding are Gate's own; only the tool's suggestion is replaced.
test.use({ withClaude: true, withSuggestions: true });

const GOAL = 'Finish the checkout';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const asked = (prompt) => JSON.parse(prompt.slice(prompt.lastIndexOf('\n{') + 1));
const plan = (prompt) => {
  const [{ id }] = asked(prompt).repositories, person = (preset, handle, tool) => ({ preset, handle, project: id, tool, duty: `Duty of ${handle}`, reason: `Reason for ${handle}` });
  return JSON.stringify({ name: 'Checkout', projects: [{ id, reason: 'The code is here' }], members: [person('lead', 'Kim', 'claude'), person('developer', 'Omar', 'codex'), person('reviewer', 'Rae', 'claude')] });
};
const record = (gate, match) => {
  const calls = [];
  gate.native.beforeApi = (req, _res, next) => { if (match(req)) calls.push(req.body); next(); };
  return calls;
};
const creating = ({ method, path }) => method === 'POST' && path === '/teams';
const row = (page, name) => page.locator('.team-roster-row').filter({ has: page.locator('strong').getByText(name, { exact: true }) });
const lead = (page) => page.getByRole('group', { name: 'Lead', exact: true });
const goal = (page) => page.getByLabel('What does this team do?');
const details = (page) => page.getByRole('dialog', { name: 'Session details' });
const listed = (page) => page.getByRole('complementary', { name: 'Sessions', exact: true }).locator('.monitor-session', { hasText: 'Review' });
const reviewing = (page) => expect(page.getByRole('heading', { name: 'Review your team' })).toBeVisible();
const chat = (page) => page.getByRole('textbox', { name: 'Message the team' });

async function start(page) {
  await button(page, 'Session details').click();
  await button(details(page), 'Start a team').click();
  await expect(goal(page)).toBeVisible();
}
async function byHand(page, gate, text = GOAL) {
  await gate.open(page);
  await start(page);
  await goal(page).fill(text);
  await button(page, 'Set up by hand').click();
  await reviewing(page);
}
/** The team that Gate stored, with the lead's conversation. */
const stored = (gate) => gate.teamStore.teams().map(({ id, name }) => {
  const members = gate.teamStore.members(id);
  return { id, name, members, session: gate.teamStore.session(members[0].id) };
});

test('a conversation starts a team, leads it and opens from its first message', async ({ page, gate }) => {
  gate.native.suggest = async (_serverId, prompt) => plan(prompt);
  gate.native.models = [{ model: 'gpt-test', displayName: 'Test model', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }] }];
  await gate.open(page);
  await expect(listed(page)).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Not sent yet');
  await start(page);
  await expect(page.getByText('This conversation leads and keeps what it knows.')).toBeVisible();
  await expect(lead(page)).toContainText('Review');
  await expect(lead(page)).toContainText('Development · /repo');
  await expect(page.getByText('Reads the goal and folder, not the conversation. Uses a little quota.')).toBeVisible();
  await expect(page.getByText('Still working')).toHaveCount(0);

  // The way back keeps both the draft and what was not sent.
  await goal(page).fill(GOAL);
  await button(page, 'Back to Review').click();
  await expect(composer).toHaveValue('Not sent yet');
  await start(page);
  await expect(goal(page)).toHaveValue(GOAL);

  const suggestions = record(gate, ({ method, path }) => method === 'POST' && path === '/teams/proposals');
  await button(page, 'Suggest a team').click();
  await reviewing(page);
  expect(suggestions[0].keep).toEqual([expect.objectContaining({ role: 'lead', sessionId: 'native', cwd: '/repo', keep: true })]);
  await expect(page.locator('.team-roster-row strong')).toHaveText(['Lead', 'Omar', 'Rae']);
  await expect(row(page, 'Lead')).toContainText('This conversation: Review');

  // What comes from the conversation can be read, not changed.
  const fields = page.getByRole('group', { name: /^Member / });
  await expect(fields.getByRole('group', { name: 'From the conversation' })).toContainText('ConversationReviewToolCodex · DevelopmentDirectory/repo');
  await expect(fields.getByRole('button', { name: /^(Role|Remove)/ })).toHaveCount(0);
  await expect(fields.getByLabel('Working directory')).toHaveCount(0);
  await expect(fields.getByRole('combobox', { name: 'Model' })).toHaveText('Same as the conversation');
  await expect(fields.getByText(/^(Current model|Starts with)/)).toHaveCount(0);
  await fields.getByLabel('Name', { exact: true }).fill('Sam');
  await fields.getByLabel('Duty', { exact: true }).fill('Keep the plan');
  await row(page, 'Omar').click();
  await page.getByRole('button', { name: /^Role: / }).click();
  const roles = page.getByRole('dialog', { name: 'Role for Omar' });
  await expect(roles.getByRole('button', { name: /^Tester/ })).toBeVisible();
  await expect(roles.getByRole('button', { name: /^Lead/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Starting over keeps the lead.
  page.once('dialog', (dialog) => dialog.accept());
  await button(page, 'Start over').click();
  await expect(goal(page)).toHaveValue('');
  await goal(page).fill(GOAL);
  await button(page, 'Suggest a team').click();
  await reviewing(page);
  await expect(page.locator('.team-roster-row strong')).toHaveText(['Sam', 'Omar', 'Rae']);

  const created = record(gate, creating);
  await button(page, 'Create team').dblclick();
  await expect(chat(page)).toBeVisible();
  expect(created).toHaveLength(1);
  expect(created[0].members.map(({ handle, sessionId }) => [handle, sessionId])).toEqual([['Sam', 'native'], ['Omar', undefined], ['Rae', undefined]]);
  expect(created[0].members[0]).toMatchObject({ duty: 'Keep the plan', role: 'lead', cwd: '/repo' });
  expect(created[0].members[0].model).toBeUndefined();
  expect(stored(gate)).toEqual([expect.objectContaining({ name: 'Checkout', session: expect.objectContaining({ sessionId: 'native' }) })]);
  expect(gate.native.writes).toEqual([]);

  await expect(listed(page)).toHaveCount(0);
  const first = page.getByRole('article').first();
  await expect(first.getByRole('heading')).toContainText('Sam continues “Review”');
  await expect(first).toContainText('The conversation opens from here.');
  await expect(page.getByText('Tell the team what you want in one message.')).toBeVisible();
  // Both modes show it with the button.
  await page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: /^Simple/ }).click();
  await expect(first.getByRole('heading')).toContainText('Sam continues “Review”');
  await button(first, 'Open session').click();
  await expect(composer).toHaveValue('Not sent yet');
  await button(page, 'Session details').click();
  await expect(button(details(page), 'Continue in new task')).toBeVisible();
  await expect(button(details(page), 'Start a team')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await button(page, 'Return to Checkout').click();
  await expect(first).toBeVisible();
});

test('a busy conversation is not interrupted and takes up the team when it is done', async ({ page, gate }) => {
  gate.native.thread.status = { type: 'active', activeFlags: [] };
  gate.native.turns = [{ id: 'own-turn', status: 'inProgress' }];
  await gate.open(page);
  await start(page);
  await expect(lead(page)).toContainText('Still working. It is not interrupted.');
  await goal(page).fill(GOAL);
  await button(page, 'Set up by hand').click();
  await reviewing(page);
  await expect(page.getByText('The team starts once it finishes its current work. This conversation moves into the team and returns to your list if it leaves.')).toBeVisible();
  await button(page, 'Create team').click();
  await chat(page).fill('Start with the cart');
  await chat(page).press('Enter');
  await expect(page.getByRole('list', { name: 'Working now' })).toContainText('Lead finishes its current work first');
  expect(gate.native.writes).toEqual([]);
  gate.native.thread.status = { type: 'idle' };
  gate.native.turns = [{ id: 'own-turn', status: 'completed' }];
  await expect.poll(() => gate.native.writes.map(({ method, params }) => [method, params.threadId])).toEqual([['turn/start', 'native']]);
});

test('an older Gate shows why a conversation cannot start a team', async ({ page, gate }) => {
  gate.native.beforeApi = (req, res, next) => {
    if (req.path !== '/teams' || req.method !== 'GET') return next();
    const send = res.json.bind(res);
    res.json = (body) => { delete body.leadSession; return send(body); };
    next();
  };
  await gate.open(page);
  await button(page, 'Session details').click();
  const entry = button(details(page), 'Start a team');
  await expect(entry).toBeDisabled();
  await expect(entry).toHaveAccessibleDescription('Update Gate on “127.0.0.1” first.');
  // A link that was kept says the same.
  await page.goto(`${gate.origin}/#team/new/${encodeURIComponent(gate.serverUrl.split('/').at(-1))}/native`);
  await expect(page.getByText('Update Gate on “127.0.0.1” first.')).toBeVisible();
  await expect(goal(page)).toHaveCount(0);
});

test('a team that was faster leaves the draft and the conversation alone', async ({ page, gate }) => {
  await byHand(page, gate);
  await page.getByLabel('Team name').fill('Too late');
  const cwd = '/repo', serverId = gate.serverUrl.split('/').at(-1);
  const other = await page.request.post(gate.origin + '/api/teams', { headers: { Origin: gate.origin }, data: { name: 'Faster', goal: 'Win', members: [
    { handle: 'Ann', role: 'lead', serverId, cwd, sessionId: 'native' }, { handle: 'Bo', role: 'reviewer', serverId, cwd }] } });
  expect(other.status()).toBe(201);
  await button(page, 'Create team').click();
  await expect(page.getByRole('alert')).toHaveText('Not created: This conversation already belongs to a team. Your draft and the conversation are unchanged.');
  await expect(page.getByLabel('Team name')).toHaveValue('Too late');
  await expect(row(page, 'Lead')).toBeVisible();
  expect(stored(gate).map(({ name }) => name)).toEqual(['Faster']);
  expect(gate.native.writes).toEqual([]);
});

test('a lost answer does not claim that nothing was created', async ({ page, gate }) => {
  await byHand(page, gate);
  // Chromium itself repeats a request once when its connection breaks.
  let broken = true;
  gate.native.beforeApi = (req, res, next) => {
    if (broken && creating(req)) res.json = () => req.socket.destroy();
    next();
  };
  await button(page, 'Create team').click();
  await expect(page.getByRole('alert')).toContainText('Gate did not confirm the team');
  broken = false;
  await button(page, 'Create team').click();
  await expect(page.getByRole('alert')).toContainText('already belongs to a team');
  expect(stored(gate)).toHaveLength(1);
});

test('each conversation and the ordinary new team keep a draft of their own', async ({ page, gate }) => {
  gate.secondary.sessions.set('notes', { id: 'notes', name: 'Notes', cwd: '/notes', state: 'idle', preview: '', canInput: true, updatedAt: 1700000000000 });
  await gate.open(page);
  await start(page);
  await goal(page).fill('From Review');
  await button(page, 'New team').click();
  await expect(goal(page)).toHaveValue('');
  await expect(lead(page)).toHaveCount(0);
  await goal(page).fill('Ordinary');
  await page.goto(`${gate.origin}/#session/${gate.claudeId}/notes`);
  await start(page);
  await expect(lead(page)).toContainText('Notes');
  await expect(goal(page)).toHaveValue('');
  await goal(page).fill('From Notes');
  await button(page, 'New team').click();
  await expect(goal(page)).toHaveValue('Ordinary');
  await page.goto(`${gate.origin}/#team/new/${encodeURIComponent(gate.serverUrl.split('/').at(-1))}/native`);
  await expect(goal(page)).toHaveValue('From Review');
  // A reload forgets the draft but still knows the conversation.
  await page.reload();
  await expect(lead(page)).toContainText('Review');
  await expect(goal(page)).toHaveValue('');
});

test('the others start in the repository of the conversation, or in its folder without one', async ({ page, gate }) => {
  await byHand(page, gate);
  const repositories = page.getByRole('region', { name: 'Repositories' });
  await expect(repositories).toContainText('repo');
  await expect(row(page, 'developer')).not.toContainText('Needs');
  await button(repositories, 'Remove repo').click();
  await expect(repositories.getByLabel('Directory')).toHaveValue('/repo');
  await expect(row(page, 'Lead')).toContainText('This conversation: Review');
  const created = record(gate, creating);
  await button(page, 'Create team').click();
  await expect(chat(page)).toBeVisible();
  expect(new Set(created[0].members.map(({ cwd }) => cwd))).toEqual(new Set(['/repo']));
});

test('a folder outside Git is never taken for a repository', async ({ page, gate }) => {
  const created = [], prompts = [];
  gate.native.suggest = async (_serverId, prompt) => { prompts.push(prompt); return plan(prompt); };
  gate.native.beforeApi = (req, res, next) => {
    if (creating(req)) created.push(req.body);
    return req.path.endsWith('/git/worktrees') ? res.json(null) : next();
  };
  // The goal names the folder, so the suggestion of the tool and the match by name both choose it.
  await byHand(page, gate, 'Improve repo');
  const repositories = page.getByRole('region', { name: 'Repositories' }), directory = repositories.getByLabel('Directory');
  const outside = async (path) => {
    await expect(directory).toHaveValue(path);
    await expect(repositories.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
    await expect(button(page, 'Create team')).toBeEnabled();
  };
  await outside('/repo');
  // A member the user changed takes the directory of the team too, unless it has one of its own.
  await row(page, 'developer').click();
  await page.getByRole('group', { name: 'Member developer' }).getByLabel('Duty', { exact: true }).fill('My own duty');
  await directory.fill('/repo/manual');
  await button(page, 'Suggest again').click();
  await expect(row(page, 'Omar')).toBeVisible();
  await outside('/repo/manual');

  page.once('dialog', (dialog) => dialog.accept());
  await button(page, 'Start over').click();
  await goal(page).fill('Improve repo');
  await button(page, 'Suggest a team').click();
  await reviewing(page);
  await expect(row(page, 'Omar')).toBeVisible();
  await outside('/repo');
  await directory.fill('/repo/manual');
  await row(page, 'Rae').click();
  await page.getByRole('group', { name: 'Member Rae' }).getByLabel('Working directory').fill('/repo');
  await button(page, 'Suggest again').click();
  await expect(page.getByText('Members updated. Rae stayed as you left it.')).toBeVisible();
  await outside('/repo/manual');
  expect(prompts).toHaveLength(3);
  await button(page, 'Create team').click();
  await expect(chat(page)).toBeVisible();
  expect(created[0].members.map(({ handle, cwd }) => [handle, cwd]).sort()).toEqual([['Lead', '/repo'], ['Omar', '/repo/manual'], ['Rae', '/repo']]);
});

test('a failed suggestion does not bring a folder outside Git back as a repository', async ({ page, gate }) => {
  gate.native.suggest = async () => 'nothing useful';
  gate.native.beforeApi = (req, res, next) => req.path.endsWith('/git/worktrees') ? res.json(null) : next();
  await gate.open(page);
  await start(page);
  await goal(page).fill('Improve repo');
  await button(page, 'Suggest a team').click();
  await expect(page.getByText('gave an answer that Gate cannot use')).toBeVisible();
  await button(page, 'Set up by hand').click();
  await reviewing(page);
  await expect(page.getByRole('region', { name: 'Repositories' }).getByLabel('Directory')).toHaveValue('/repo');
  await expect(page.getByText('matching repository names')).toHaveCount(0);
  await expect(button(page, 'Create team')).toBeEnabled();
});

test('the keyboard is enough', async ({ page, gate }) => {
  await gate.open(page);
  await button(page, 'Session details').focus();
  await page.keyboard.press('Enter');
  await button(details(page), 'Start a team').focus();
  await page.keyboard.press('Enter');
  await expect(goal(page)).toBeFocused();
  await page.keyboard.type(GOAL);
  await button(page, 'Set up by hand').focus();
  await page.keyboard.press('Enter');
  await reviewing(page);
  await expect(page.getByRole('heading', { name: 'Review your team' })).toBeFocused();
  await button(page, 'Create team').focus();
  await page.keyboard.press('Enter');
  const open = button(page.getByRole('article').first(), 'Open session');
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('everything can be tapped', async ({ page, gate }) => {
    await gate.open(page);
    await button(page, 'Session details').tap();
    await button(details(page), 'Start a team').tap();
    await expect(lead(page)).toBeVisible();
    const tall = async (target) => expect((await target.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await goal(page).fill(GOAL);
    await tall(button(page, 'Suggest a team'));
    await button(page, 'Set up by hand').tap();
    await reviewing(page);
    await row(page, 'Lead').tap();
    const sheet = page.getByRole('dialog', { name: 'Lead' });
    await expect(sheet.getByRole('group', { name: 'From the conversation' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
    await button(sheet, 'Done').tap();
    await tall(button(page, 'Create team'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await button(page, 'Create team').tap();
    const open = button(page.getByRole('article').first(), 'Open session');
    await expect(open).toBeVisible();
    await tall(open);
    await open.tap();
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
    await expect(button(page, 'Return to Finish the checkout')).toBeVisible();
  });
});
