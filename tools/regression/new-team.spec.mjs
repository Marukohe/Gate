import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Setting up a team: the suggestion of a connected tool, its failures, roles and what the user changed.
// Only the tool's answer is replaced. Checks, fallbacks and the job itself are Gate's own.
test.use({ withClaude: true, withSuggestions: true });

const GOAL = 'Build our shop: the web store and the refund API';
const code = (name) => `/home/alex/code/${name}`;
const person = (preset, handle, project, tool, reason, duty = `Duty of ${handle}`) => ({ preset, handle, project, tool, duty, reason });
const asked = (prompt) => JSON.parse(prompt.slice(prompt.lastIndexOf('\n{') + 1));
/** A sensible answer to the goal above. */
const shop = (prompt) => {
  const { repositories } = asked(prompt), at = (name) => repositories.find((repository) => repository.name === name).id;
  const web = at('shop-web'), backend = at('shop-api');
  return JSON.stringify({ name: 'Shop launch', projects: [{ id: web, reason: 'Your goal names the web store' }, { id: backend, reason: 'Refunds are handled here' }], members: [
    person('lead', 'Kim', web, 'claude', 'Keeps both parts in step'), person('frontend-developer', 'Mina', web, 'claude', 'The store needs pages'),
    person('backend-developer', 'Omar', backend, 'codex', 'The refund API is separate'), person('reviewer', 'Rae', backend, 'codex', 'Another tool checks the work')] });
};
const repositories = (gate, names = ['shop-web', 'shop-api', 'notes']) => names.forEach((name, index) =>
  gate.secondary.sessions.set(name, { id: name, name, cwd: code(name), state: 'idle', updatedAt: 1700000000000 + index }));
/** Records the calls to the team API without changing them. */
const record = (gate, match) => {
  const calls = [];
  gate.native.beforeApi = (req, _res, next) => { if (match(req)) calls.push({ method: req.method, path: req.path, body: req.body }); next(); };
  return calls;
};
const proposals = ({ path }) => path.startsWith('/teams/proposal');

async function start(page, gate, goal = GOAL) {
  await gate.open(page);
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await page.getByLabel('What does this team do?').fill(goal);
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const reviewing = (page) => expect(page.getByRole('heading', { name: 'Review your team' })).toBeVisible();
async function suggest(page, gate, goal) {
  await start(page, gate, goal);
  await button(page, 'Suggest a team').click();
  await reviewing(page);
}
const rowOf = (page, name) => page.locator('.team-roster-row').filter({ has: page.locator('strong').getByText(name, { exact: true }) });
async function member(page, name) {
  const row = rowOf(page, name);
  if (await row.getAttribute('aria-current') !== 'true') await row.click();
  return page.getByRole('group', { name: `Member ${name}`, exact: true });
}
const names = (page) => page.locator('.team-roster-row strong').allTextContents();
async function pickRole(page, from, to) {
  await button(page, `Role: ${from}`).click();
  const dialog = page.getByRole('dialog', { name: /^Role for / });
  await dialog.getByRole('button', { name: new RegExp(`^${to}`) }).first().click();
  await expect(dialog).toHaveCount(0);
}
async function create(page) {
  const sent = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/teams');
  await button(page, 'Create team').click();
  const { members, ...team } = (await sent).postDataJSON();
  await expect(page.getByRole('textbox', { name: 'Message the team' })).toBeVisible();
  return { ...team, members };
}

test('a suggested team can be reviewed, given other roles and created', async ({ page, gate }) => {
  repositories(gate);
  gate.native.suggest = async (_serverId, prompt) => shop(prompt);
  await start(page, gate);
  // The tool that is asked is named before the click, because it uses quota.
  await expect(page.getByText('Asks Claude Code on Development', { exact: false })).toBeVisible();
  await button(page, 'Suggest a team').click();
  await reviewing(page);
  await expect(page.getByLabel('Team name')).toHaveValue('Shop launch');
  await expect(page.getByRole('region', { name: 'Repositories' })).toContainText('Refunds are handled here');
  await expect(rowOf(page, 'Mina')).toContainText('Frontend developer');
  await expect(rowOf(page, 'Mina')).toContainText('The store needs pages');
  await expect(page.getByText('4 members · 2 repositories', { exact: true })).toBeVisible();

  // A preset brings its duty.
  let fields = await member(page, 'Mina');
  await pickRole(page, 'Frontend developer', 'UX designer');
  await expect(fields.getByLabel('Duty', { exact: true })).not.toHaveValue('Duty of Mina');
  const duty = await fields.getByLabel('Duty', { exact: true }).inputValue();
  expect(duty).toBeTruthy();
  // A duty the user wrote stays, with the preset one click away.
  await fields.getByLabel('Duty', { exact: true }).fill('Draw the checkout');
  await pickRole(page, 'UX designer', 'Marketing');
  await expect(fields.getByLabel('Duty', { exact: true })).toHaveValue('Draw the checkout');
  await button(fields, 'Use the Marketing preset').click();
  await expect(fields.getByLabel('Duty', { exact: true })).not.toHaveValue(/Draw the checkout/);
  await expect(fields.getByText('Your own duty stayed.')).toHaveCount(0);

  // A role in the user's own words.
  fields = await member(page, 'Omar');
  await button(fields, 'Role: Backend developer').click();
  await button(page.getByRole('dialog', { name: 'Role for Omar' }), 'Write your own role').click();
  const custom = page.getByRole('dialog', { name: 'Write your own role' });
  await custom.getByLabel('Role', { exact: true }).fill('Payments expert');
  await custom.getByLabel('Duty', { exact: true }).fill('Own refunds');
  await button(custom, 'Use this role').click();
  await expect(rowOf(page, 'Omar')).toContainText('Payments expert');

  // A team keeps one lead. The previous one is told apart before the choice.
  fields = await member(page, 'Kim');
  await expect(button(fields, 'Remove Kim from team')).toBeDisabled();
  await member(page, 'Rae');
  await button(page, 'Role: Reviewer').click();
  await page.getByRole('button', { name: /^Lead\s*Kim becomes a developer$/ }).click();
  await expect(rowOf(page, 'Kim')).toContainText('Developer');
  await expect(rowOf(page, 'Rae')).toContainText('Lead');

  const team = await create(page);
  expect(team).toMatchObject({ name: 'Shop launch', goal: GOAL });
  expect(team.members.map(({ handle, role, title }) => [handle, role, title])).toEqual([
    ['Kim', 'developer', 'Developer'], ['Mina', 'developer', 'Marketing'], ['Omar', 'developer', 'Payments expert'], ['Rae', 'lead', 'Lead']]);
  expect(team.members[2]).toMatchObject({ duty: 'Own refunds', cwd: code('shop-api') });

  // The members panel shows the titles, and settings use the same editor.
  await page.getByRole('button', { name: /^Members/ }).click();
  await expect(page.getByRole('complementary', { name: 'Members' }).or(page.getByRole('dialog', { name: 'Members' }))).toContainText('Payments expert');
  await button(page, 'Close members').click();
  await button(page, 'Team settings').click();
  const form = page.getByRole('form', { name: 'Team settings' });
  await form.getByRole('tab', { name: /^Members/ }).click();
  await member(page, 'Mina');
  await pickRole(page, 'Marketing', 'Tester');
  const put = page.waitForRequest((request) => request.method() === 'PUT');
  await button(form, 'Save team').click();
  expect((await put).postDataJSON().members.find(({ handle }) => handle === 'Mina')).toMatchObject({ role: 'tester', title: 'Tester' });
  await expect(form).toHaveCount(0);
  await button(page, 'Team settings').click();
  await form.getByRole('tab', { name: /^Members/ }).click();
  await expect(rowOf(page, 'Mina')).toContainText('Tester');
  await expect(rowOf(page, 'Omar')).toContainText('Payments expert');
  // A new draft starts empty.
  await button(page, 'New team').click();
  await expect(page.getByLabel('What does this team do?')).toHaveValue('');
});

test('waiting for a suggestion runs once, survives leaving the page and can be cancelled', async ({ page, gate }) => {
  repositories(gate);
  const calls = record(gate, proposals), prompts = [], aborted = [];
  let answer;
  gate.native.suggest = (_serverId, prompt, signal) => new Promise((resolve) => {
    prompts.push(prompt);
    signal.addEventListener('abort', () => { aborted.push(prompt); resolve(undefined); });
    answer = () => resolve(shop(prompt));
  });
  await start(page, gate);
  await button(page, 'Suggest a team').dblclick();
  await expect(page.getByText('Claude Code is planning your team')).toBeVisible();
  await expect(page.getByLabel('What does this team do?')).not.toBeEditable();
  await button(page, 'Cancel').click();
  await expect(button(page, 'Suggest a team')).toBeEnabled();
  await expect(page.getByLabel('What does this team do?')).toHaveValue(GOAL);
  await expect.poll(() => aborted.length).toBe(1);
  expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
  expect(calls.filter(({ method }) => method === 'DELETE')).toHaveLength(1);

  await button(page, 'Suggest a team').click();
  await expect.poll(() => prompts.length).toBe(2);
  await page.goBack();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  answer();
  await button(page, 'New team').click();
  await reviewing(page);
  await page.getByLabel('Team name').fill('Spring sale');
  await page.goBack();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await button(page, 'New team').click();
  await expect(page.getByLabel('Team name')).toHaveValue('Spring sale');
  expect(prompts).toHaveLength(2);

  await button(page, 'Start over').click();
  await page.getByRole('dialog', { name: 'Start over?' }).getByRole('button', { name: 'Start over', exact: true }).click();
  await expect(page.getByLabel('What does this team do?')).toHaveValue('');
});

test('a failed suggestion keeps the goal and offers another tool or setting up by hand', async ({ page, gate }) => {
  repositories(gate);
  const used = [];
  let reply = () => 'Sure, here is your team!';
  gate.native.suggest = async (serverId, prompt) => { used.push(serverId); return reply(prompt); };
  await start(page, gate);
  await button(page, 'Suggest a team').click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Claude Code gave an answer that Gate cannot use');
  await expect(page.getByLabel('What does this team do?')).toHaveValue(GOAL);
  reply = () => { throw new Error('Offline'); };
  await button(alert, 'Try again').click();
  await expect(alert).toContainText('Claude Code could not plan the team');
  reply = shop;
  await button(alert, 'Ask Codex instead').click();
  await reviewing(page);
  expect(used).toEqual([gate.claudeId, gate.claudeId, gate.serverUrl.split('/').at(-1)]);
  await expect(alert).toHaveCount(0);

  // A failure while reviewing leaves every member alone.
  reply = () => 'nonsense';
  await (await member(page, 'Mina')).getByLabel('Duty', { exact: true }).fill('Mine');
  await button(page, 'Suggest again').click();
  await expect(alert).toContainText('The members below did not change.');
  expect(await names(page)).toEqual(['Kim', 'Mina', 'Omar', 'Rae']);
  await button(alert, 'Dismiss').click();
  await expect(alert).toHaveCount(0);

  await button(page, 'Start over').click();
  await page.getByRole('dialog', { name: 'Start over?' }).getByRole('button', { name: 'Start over', exact: true }).click();
  await page.getByLabel('What does this team do?').fill(GOAL);
  await button(page, 'Suggest a team').click();
  await button(alert, 'Set up by hand').click();
  await reviewing(page);
  const team = page.getByLabel('Team name');
  await expect(team).toHaveValue(GOAL);
  expect((await names(page)).length).toBeGreaterThanOrEqual(2);
});

test('setting up by hand after a failure follows the current goal', async ({ page, gate }) => {
  repositories(gate);
  gate.native.suggest = async () => 'nonsense';
  await start(page, gate, 'Maintain shop-web');
  await button(page, 'Suggest a team').click();
  await expect(page.getByRole('alert')).toContainText('cannot use');
  const goal = 'Optimize the JavaScript Virtual Machine - v8';
  await page.getByLabel('What does this team do?').fill(goal);
  await button(page, 'Set up by hand').click();
  await reviewing(page);
  await expect(page.getByLabel('Team name')).toHaveValue(goal);
  const region = page.getByRole('region', { name: 'Repositories' });
  await expect(region).not.toContainText('shop-web');
  await expect(page.getByText('matching repository names', { exact: false })).toHaveCount(0);
  await region.getByLabel('Directory', { exact: true }).fill('/src/v8');
  const team = await create(page);
  expect(team).toMatchObject({ name: goal, goal });
  expect(new Set(team.members.map(({ cwd }) => cwd))).toEqual(new Set(['/src/v8']));
});

test.describe('two servers', () => {
  test.use({ claudeOn: { name: 'Design', host: 'design.local' } });
  test('a tool the user chose stays when a repository or the server of the team is elsewhere', async ({ page, gate }) => {
    repositories(gate, ['shop-web']);
    const codex = gate.serverUrl.split('/').at(-1);
    await start(page, gate, 'Tidy up');
    await button(page, 'Set up by hand').click();
    await reviewing(page);
    const tool = async (label) => {
      await page.getByRole('combobox', { name: 'Tool and server' }).click();
      await page.getByRole('option', { name: label, exact: true }).click();
    };
    const developer = await member(page, 'developer');
    await tool('Claude Code · Design');
    await tool('Codex · Development');
    const region = page.getByRole('region', { name: 'Repositories' });
    await region.getByLabel('Directory', { exact: true }).fill('/src/v8');
    for (const server of ['Development', 'Design']) {
      await region.getByRole('combobox', { name: 'Server' }).click();
      await page.getByRole('option', { name: server, exact: true }).click();
      await expect(developer.getByRole('combobox', { name: 'Tool and server' })).toHaveText('Codex · Development');
    }
    await button(page, 'Choose one of yours').click();
    const dialog = page.getByRole('dialog', { name: 'Repositories' });
    await dialog.getByRole('checkbox', { name: /shop-web/ }).check();
    await button(dialog, 'Done').click();
    await expect(dialog).toHaveCount(0);

    // The repository is on the other server, so its path is of no use to this member.
    await expect(developer.getByRole('combobox', { name: 'Tool and server' })).toHaveText('Codex · Development');
    await expect(developer.getByLabel('Working directory')).toHaveValue('');
    await expect(page.getByText('developer: Needs a working directory', { exact: true })).toBeVisible();
    await expect(button(page, 'Create team')).toBeDisabled();
    await developer.getByLabel('Working directory').fill('/src/v8');
    const team = await create(page);
    const { members } = team;
    expect(members.find(({ handle }) => handle === 'developer')).toMatchObject({ serverId: codex, cwd: '/src/v8' });
    expect(members.find(({ role }) => role === 'lead')).toMatchObject({ serverId: gate.claudeId, cwd: code('shop-web') });
    expect(members.find(({ handle }) => handle === 'shop-web')).toMatchObject({ serverId: gate.claudeId, cwd: code('shop-web') });
  });
});

test('without a fitting repository the members start in the directory the user names', async ({ page, gate }) => {
  repositories(gate);
  gate.native.suggest = async () => JSON.stringify({ name: 'V8 performance', reason: 'None of your repositories contains V8.', projects: [],
    members: [person('lead', 'Kim', null, 'claude', 'Splits the goal'), person('researcher', 'Noor', null, 'codex', 'Finds slow paths')] });
  await suggest(page, gate, 'Optimize the JavaScript Virtual Machine - v8');
  const region = page.getByRole('region', { name: 'Repositories' });
  await expect(region).toContainText('None of your repositories contains V8.');
  await expect(page.getByText('Add a directory to continue', { exact: true })).toBeVisible();
  await expect(button(page, 'Create team')).toBeDisabled();
  // One missing directory is asked for once.
  await expect(page.getByText('Needs a working directory')).toHaveCount(0);
  await region.getByLabel('Directory', { exact: true }).fill('v8');
  await expect(page.getByText('Kim: Use a full path for the working directory', { exact: true })).toBeVisible();
  await region.getByLabel('Directory', { exact: true }).fill('/src/v8');
  await (await member(page, 'Noor')).getByLabel('Working directory').fill('/src/notes');
  const team = await create(page);
  expect(team.members.map(({ handle, cwd }) => [handle, cwd])).toEqual([['Kim', '/src/v8'], ['Noor', '/src/notes']]);
});

test('members the user changed stay when repositories change or a new suggestion arrives', async ({ page, gate }) => {
  repositories(gate);
  const calls = record(gate, proposals);
  gate.native.suggest = async (_serverId, prompt) => shop(prompt);
  await suggest(page, gate);
  await expect(page.getByText('It replaces the members you have not changed.', { exact: false })).toBeVisible();
  const fields = await member(page, 'Omar');
  await fields.getByLabel('Duty', { exact: true }).fill('Refunds only');

  // Removing both repositories drops only the developer nobody touched, and says so.
  await button(page, 'Remove shop-web').click();
  await expect(page.getByRole('status').filter({ hasText: 'Removed Mina.' })).toBeVisible();
  await button(page, 'Remove shop-api').click();
  await expect(page.getByLabel('Directory', { exact: true })).toBeVisible();
  await expect(rowOf(page, 'Omar')).toContainText('Refunds only');
  await button(page, 'Choose one of yours').click();
  const dialog = page.getByRole('dialog', { name: 'Repositories' });
  await dialog.getByLabel('Find a repository').fill('note');
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await dialog.getByRole('checkbox', { name: /notes/ }).check();
  await button(dialog, 'Done').click();
  await expect(dialog).toHaveCount(0);
  await expect(rowOf(page, 'notes')).toContainText('Developer');
  expect(calls.filter(({ path }) => path === '/teams/proposals')).toHaveLength(1);

  // The tool answers with shop-web and shop-api, but the user chose notes.
  await button(page, 'Suggest again').click();
  await expect(page.getByText('Members updated. Omar stayed as you left it. Your repositories stayed too.', { exact: true })).toBeVisible();
  expect(calls.findLast(({ path, method }) => path === '/teams/proposals' && method === 'POST').body.keep.map(({ handle, duty }) => [handle, duty])).toEqual([['Omar', 'Refunds only']]);
  await expect(rowOf(page, 'Omar')).toContainText('Refunds only');
  await expect(page.getByRole('region', { name: 'Repositories' }).getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Repositories' })).toContainText('notes');
});

test('a repository without room for an owner and the member limit are explained', async ({ page, gate }) => {
  const many = Array.from({ length: 21 }, (_, index) => `part-${index}`);
  repositories(gate, ['shop-web', 'shop-api', ...many]);
  gate.native.suggest = async (_serverId, prompt) => shop(prompt);
  await suggest(page, gate);
  await member(page, 'Kim');
  await (await member(page, 'Kim')).getByLabel('Duty', { exact: true }).fill('Keep Kim');
  for (let index = 0; index < 5; index++) {
    await button(page, 'Add member').click();
    await page.getByRole('dialog', { name: 'Add a member' }).getByRole('button', { name: /^Researcher/ }).click();
    await (await member(page, index ? `researcher-${index + 1}` : 'researcher')).getByLabel('Working directory').fill(code('notes'));
  }
  // Kim owns shop-web, and nobody is left for shop-api.
  await button(page, 'Suggest again').click();
  await expect(page.getByText('No one could cover shop-api.', { exact: false })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Repositories' }).getByRole('listitem')).toHaveCount(1);
  expect(await names(page)).toHaveLength(6);

  // Seventeen more repositories would need a team of more than twenty.
  await button(page, 'Add repository').click();
  const dialog = page.getByRole('dialog', { name: 'Repositories' });
  for (const name of many.slice(0, 17)) await dialog.getByRole('checkbox', { name: new RegExp(`${name} `) }).check();
  await button(dialog, 'Done').click();
  await expect(dialog.getByRole('alert')).toContainText('20');
  await page.keyboard.press('Escape');
  expect(await names(page)).toHaveLength(6);
  await expect(page.getByRole('region', { name: 'Repositories' }).getByRole('listitem')).toHaveCount(1);
});

test('a Gate without suggestions and presets still matches repositories and creates a team', async ({ page, gate }) => {
  repositories(gate);
  gate.native.suggest = async () => { throw new Error('An older Gate has no suggestions.'); };
  gate.native.beforeApi = (req, res, next) => {
    const json = res.json.bind(res);
    if (req.path.startsWith('/teams/proposals') || req.path === '/teams/roles') return void res.status(404).json({ error: 'Not found' });
    if (req.path === '/teams' && req.method === 'GET') res.json = ({ roles: _roles, ...body }) => json(body);
    if (req.path === '/teams/proposal') {
      // It knew neither kept members nor the source.
      delete req.body.members; delete req.body.previousProjects;
      res.json = ({ source: _source, ...body }) => json(body);
    }
    next();
  };
  await suggest(page, gate, 'Maintain shop-web');
  await expect(page.getByRole('region', { name: 'Repositories' })).toContainText('shop-web');
  await (await member(page, 'tester')).getByLabel('Duty', { exact: true }).fill('Click through');
  await button(page, 'Role: Tester').click();
  const dialog = page.getByRole('dialog', { name: 'Role for tester' });
  await expect(button(dialog, 'Write your own role')).toHaveCount(0);
  await dialog.getByRole('button', { name: /^Reviewer/ }).click();
  await button(page, 'Add repository').click();
  await page.getByRole('dialog', { name: 'Repositories' }).getByRole('checkbox', { name: /notes/ }).check();
  await button(page.getByRole('dialog', { name: 'Repositories' }), 'Done').click();
  await expect(rowOf(page, 'notes')).toBeVisible();
  await expect(rowOf(page, 'tester')).toContainText('Click through');
  const team = await create(page);
  expect(team.members.filter(({ role }) => role === 'lead')).toHaveLength(1);
  expect(team.members.find(({ handle }) => handle === 'tester')).toMatchObject({ role: 'reviewer', duty: 'Click through' });
});

/** Rewrites the connections that the browser sees, as other Gates would report them. */
function connections(gate, change) {
  const state = { change };
  gate.native.beforeApi = (req, res, next) => {
    if (req.path === '/monitor') {
      delete req.headers['if-none-match']; delete req.headers['accept-encoding'];
      const end = res.end.bind(res);
      res.end = (json) => {
        const body = JSON.parse(json);
        res.removeHeader('ETag');
        return end(JSON.stringify({ ...body, servers: body.servers.map((server) => server.tool === 'ssh' ? server : state.change(server)) }));
      };
    }
    next();
  };
  return state;
}

test('without AI the goal and the review say why, until a tool can plan a team', async ({ page, gate }) => {
  repositories(gate);
  const asks = [];
  gate.native.suggest = async (serverId, prompt) => { asks.push(serverId); return shop(prompt); };
  const old = ({ supportsSuggestions: _supports, ...server }) => server;
  const view = connections(gate, (server) => ({ ...old(server), gatewayId: 'home', gatewayName: 'Home' }));
  const reason = page.getByRole('note', { name: 'Why no AI is used' });
  const linked = 'Claude Code and Codex are connected through Home, where Gate is too old for AI suggestions. Update it there, and Gate on Development follows once no conversation is running.';
  const fits = () => expect.poll(() => reason.evaluate((element) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= innerWidth)).toBe(true);

  await start(page, gate, 'Maintain shop-web');
  await expect(reason).toContainText('Gate will match repository names only');
  await expect(reason).toContainText(linked);
  await button(page, 'Suggest a team').click();
  await reviewing(page);
  await expect(reason).toContainText('Gate matched repository names only');
  await expect(reason).toContainText(linked);
  await page.setViewportSize({ width: 360, height: 740 });
  await expect(reason).toBeVisible();
  await fits();
  await page.setViewportSize({ width: 1440, height: 900 });

  // The Gate of an account of this Gate is too old.
  view.change = old;
  await expect(reason).toContainText('Gate on Development is too old to ask Claude Code and Codex. It updates by itself once no conversation is running there.', { timeout: 15_000 });
  // Neither tool is connected, only another one.
  view.change = (server) => ({ ...old(server), tool: 'opencode', toolName: 'OpenCode' });
  await expect(reason).toContainText('AI suggestions need Claude Code or Codex, and neither is connected.', { timeout: 15_000 });
  expect(asks).toEqual([]);

  // One capable tool is enough.
  view.change = (server) => server.tool === 'codex' ? server : old(server);
  await expect(reason).toHaveCount(0, { timeout: 15_000 });
  await button(page, 'Start over').click();
  await page.getByRole('dialog', { name: 'Start over?' }).getByRole('button', { name: 'Start over', exact: true }).click();
  await expect(page.getByText('Asks Codex on Development and uses a little of its quota.')).toBeVisible();
  await expect(reason).toHaveCount(0);

  // A tool that was asked and failed keeps its own explanation.
  gate.native.suggest = async () => { throw new Error('Offline'); };
  await page.getByLabel('What does this team do?').fill(GOAL);
  await button(page, 'Suggest a team').click();
  await expect(page.getByRole('alert')).toContainText('could not plan the team');
  await expect(reason).toHaveCount(0);

  // The name matches it falls back to have the failure as their reason, and Codex can still be asked.
  await button(page.getByRole('alert'), 'Set up by hand').click();
  await reviewing(page);
  await expect(reason).toHaveCount(0);
});

test('new team works on a phone, by keyboard and with long names', async ({ page, gate }) => {
  const long = 'a-repository-with-a-name-that-does-not-fit-on-any-phone-in-one-line';
  repositories(gate, ['shop-web', 'shop-api', long]);
  gate.native.suggest = async (_serverId, prompt) => shop(prompt);
  await page.emulateMedia({ colorScheme: 'dark' });
  await start(page, gate);
  await page.setViewportSize({ width: 360, height: 740 });
  const fits = () => expect.poll(() => page.evaluate(() => {
    // Text inside a truncated line is cut off on purpose.
    const wide = [...document.querySelectorAll('main *, [role="dialog"], [role="dialog"] *')].filter((element) => element.getClientRects().length
      && element.getBoundingClientRect().right > innerWidth + 0.5 && !element.parentElement.closest('.truncate, [class*="line-clamp"]'));
    return [document.documentElement.scrollWidth - innerWidth, ...wide.map((element) => element.outerHTML.slice(0, 160))];
  })).toEqual([0]);
  await fits();
  await page.getByLabel('What does this team do?').focus();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Suggest a team')).toBeFocused();
  await page.keyboard.press('Enter');
  await reviewing(page);
  // The button that led here is gone, so reading continues at the heading.
  await expect(page.getByRole('heading', { name: 'Review your team' })).toBeFocused();
  await fits();

  const row = rowOf(page, 'Mina');
  await row.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Mina' });
  await sheet.getByLabel('Name', { exact: true }).fill('Mina-with-a-very-long-name-for-one-row-x');
  const renamed = page.getByRole('dialog', { name: /^Mina-with/ });
  await expect(renamed).toBeVisible();
  await fits();
  await button(renamed, 'Role: Frontend developer').click();
  await expect(page.getByRole('dialog', { name: /^Role for Mina-with/ })).toBeVisible();
  await fits();
  await page.keyboard.press('Escape');
  await button(renamed, 'Done').click();
  await expect(renamed).toHaveCount(0);
  await expect(rowOf(page, 'Mina-with-a-very-long-name-for-one-row-x')).toBeFocused();
  await fits();

  await button(page, 'Add repository').click();
  const dialog = page.getByRole('dialog', { name: 'Repositories' });
  await dialog.getByRole('checkbox', { name: new RegExp(long) }).check();
  await fits();
  await button(dialog, 'Done').click();
  await expect(dialog).toHaveCount(0);
  await expect(button(page, `Remove ${long}`)).toBeVisible();
  await fits();
  await expect(button(page, 'Create team')).toBeInViewport();
  // With room the settings stand beside the list again.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.team-roster[data-beside]')).toHaveCount(1);
});
