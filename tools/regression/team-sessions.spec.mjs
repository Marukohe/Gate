import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { openTeamAndReload } from './team-tools.mjs';

// Requests through a service worker bypass page.route in WebKit, so the marks would disappear.
test.use({ withClaude: true, serviceWorkers: 'block' });

// The page can still poll after the last assertion. Finish any route.fetch calls
// before the Gate fixture closes its HTTP listener.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

const session = (id, name, cwd, state) => ({ id, name, cwd, state, preview: '', canInput: true, updatedAt: 1700000000000 });
const members = ['Build page', 'Check page'];

// A team whose two members work in /atlas and /repo. `marks` holds what the monitor reports as the team of a session.
async function setup(page, gate) {
  gate.secondary.sessions.set('solo', session('solo', 'My own task', '/repo', 'running'));
  gate.secondary.sessions.set('build', session('build', members[0], '/atlas', 'running'));
  gate.secondary.sessions.set('check', session('check', members[1], '/repo', 'waiting'));
  const marks = new Map(), team = { running: 1, needsUser: 0 }, monitor = { teamSessions: true };
  await page.route('**/api/monitor', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const snapshot = await response.json();
    for (const server of snapshot.servers) for (const item of server.sessions) {
      delete item.teamId;
      // The fixture's second tool does not announce changes, so the Gate may answer with an earlier state.
      item.state = gate.secondary.sessions.get(item.id)?.state ?? item.state;
      if (marks.has(item.id)) item.teamId = marks.get(item.id);
    }
    delete snapshot.teamSessions;
    await route.fulfill({ response, json: { ...snapshot, ...monitor } });
  });
  await page.route('**/api/teams', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const list = await response.json();
    await route.fulfill({ response, json: { ...list, teams: list.teams.map((entry) => ({ ...entry, ...team })) } });
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'Atlas', goal: 'Ship', members: [
    { handle: 'Kai', role: 'lead', duty: '', serverId: gate.claudeId, cwd: '/atlas' },
    { handle: 'Rae', role: 'reviewer', duty: '', serverId: gate.claudeId, cwd: '/repo' }] } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const detail = await (await page.request.get(`${gate.origin}/api/teams/${id}`)).json();
  for (const [index, sessionId] of ['build', 'check'].entries()) {
    const joined = await page.request.put(`${gate.origin}/api/teams/${id}/members/${detail.members[index].id}/session`, { headers, data: { sessionId } });
    expect(joined.status()).toBe(204);
  }
  const mark = () => { marks.set('build', id); marks.set('check', id); };
  return { id, marks, mark, team, monitor };
}

const parts = (page) => ({
  sidebar: page.getByRole('complementary', { name: 'Sessions', exact: true }),
  row: page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Atlas/ }),
  filter: (name) => page.getByRole('button', { name, exact: true }),
  header: (name) => page.getByRole('button', { name, exact: true }),
});
// Remembers for the life of the page whether a member's session was ever drawn in a list.
const watch = (page) => page.addInitScript((names) => {
  window.__seen = [];
  const look = () => { for (const row of document.querySelectorAll('.monitor-session')) if (names.some((name) => row.textContent.includes(name))) window.__seen.push(row.textContent); };
  new MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true });
}, members);

test('sessions of team members stay out of every list, and their team counts once', async ({ page, gate }) => {
  const { mark, team } = await setup(page, gate);
  const { sidebar, row, filter, header } = parts(page);
  await expect(sidebar.getByRole('button', { name: /^Build page/ })).toBeVisible();
  // Pins are kept while their session belongs to a team.
  const headers = { Origin: gate.origin }, key = JSON.stringify([gate.claudeId, 'build']);
  expect((await page.request.put(gate.origin + '/api/preferences/pins', { headers, data: { key, pinned: true } })).ok()).toBe(true);
  await expect(sidebar.getByRole('list', { name: 'Pinned shortcuts' })).toContainText('Build page');

  mark();
  await expect(sidebar.locator('.monitor-session', { hasText: /page/ })).toHaveCount(0);
  await expect(sidebar.getByRole('list', { name: 'Pinned shortcuts' })).toHaveCount(0);
  await expect(sidebar.getByRole('group', { name: 'Project /atlas' })).toHaveCount(0);
  await expect(sidebar.getByRole('group', { name: 'Project /repo' })).toBeVisible();
  await expect(filter('Needs you')).toHaveText(/0$/);
  await expect(filter('Running')).toHaveText(/2$/);
  await expect(header('Running sessions and teams')).toHaveText(/2$/);

  await filter('Running').click();
  await expect(row).toBeVisible();
  await expect(sidebar.locator('.monitor-session')).toHaveText([/My own task/]);
  await filter('Running').click();

  // A question of the team counts once, beside its running work.
  team.needsUser = 2;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(filter('Needs you')).toHaveText(/1$/, { timeout: 20_000 });
  team.needsUser = 0;

  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog');
  await expect(search.getByRole('option', { name: /My own task/ })).toBeVisible();
  await search.getByRole('combobox').fill('page');
  await expect(search.getByText('No matching sessions.')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Choose pinned sessions…' }).click();
  const choices = page.getByRole('dialog', { name: 'Pin sessions' });
  await expect(choices.getByRole('listitem')).toHaveCount(2);
  await expect(choices).not.toContainText('page');
  await page.keyboard.press('Escape');

  // A turn that ends inside the team is not announced; one of the user's own is.
  gate.secondary.sessions.get('build').state = 'idle';
  gate.secondary.sessions.get('solo').state = 'idle';
  const notice = page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Dismiss session notice' }) });
  await expect(notice).toContainText('My own task');
  await notice.getByRole('button', { name: 'Dismiss session notice' }).click();
  await expect(notice).toHaveCount(0);

  // The header lists the team and opens it.
  await header('Running sessions and teams').click();
  await page.getByRole('dialog', { name: 'Running sessions and teams' }).getByRole('button', { name: /^Atlas 1 working/ }).click();
  await expect(page).toHaveURL(new RegExp('#team/'));
  await expect(row).toHaveAttribute('aria-current', 'page');
});

test('a session that leaves its team returns to the lists without a notice', async ({ page, gate }) => {
  const { mark, marks } = await setup(page, gate);
  const { sidebar } = parts(page), build = sidebar.getByRole('button', { name: /^Build page/ });
  await expect(build).toBeVisible();
  mark();
  await expect(build).toHaveCount(0);
  gate.secondary.sessions.get('build').state = 'idle';
  await page.waitForResponse('**/api/monitor');
  await page.waitForResponse('**/api/monitor');
  marks.clear();
  await expect(sidebar.getByRole('group', { name: 'Project /atlas' })).toBeVisible();
  // Check once: a notice would leave by itself after eight seconds.
  await page.waitForResponse('**/api/monitor');
  expect(await page.getByRole('button', { name: 'Dismiss session notice' }).count()).toBe(0);
});

// What a session did for its team stays in the `sessions` of GET /teams for ten minutes after the task.
const worked = (page, gate, ...ids) => page.route('**/api/teams', async (route) => {
  if (route.request().method() !== 'GET') return route.fallback();
  const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } }), list = await response.json();
  await route.fulfill({ response, json: { ...list, sessions: ids.map((id) => JSON.stringify([gate.claudeId, id])),
    teams: list.teams.map((entry) => ({ ...entry, running: 1, needsUser: 0 })) } });
});

test('a busy team counts while its session is hidden and an earlier one is listed again', async ({ page, gate }) => {
  const { id, marks } = await setup(page, gate);
  // Build is the user's own again. Check works for the team, but a filter hides it.
  await worked(page, gate, 'build', 'check');
  gate.secondary.sessions.get('build').state = 'idle';
  marks.set('check', id);
  const hidden = await page.request.post(`${gate.origin}/api/servers/${gate.claudeId}/sessions/check/archive`, { headers: { Origin: gate.origin }, data: { name: members[1], cwd: '/repo' } });
  expect(hidden.ok()).toBe(true);
  await page.reload();
  const { sidebar, row, filter, header } = parts(page);
  await expect(sidebar.getByRole('group', { name: 'Project /atlas' })).toBeVisible();
  await expect(row).toBeVisible();
  await expect(filter('Running')).toHaveText(/2$/);
  await expect(header('Running sessions and teams')).toHaveText(/2$/);
  await header('Running sessions and teams').click();
  await expect(page.getByRole('dialog', { name: 'Running sessions and teams' }).getByRole('button', { name: /^Atlas 1 working/ })).toBeVisible();
});

for (const state of ['idle', 'running']) test(`new work of a session that left its team ${state} is announced`, async ({ page, gate }) => {
  const { id, marks } = await setup(page, gate);
  await worked(page, gate, 'build', 'check');
  const build = gate.secondary.sessions.get('build');
  build.state = state;
  marks.set('build', id).set('check', id);
  await page.reload();
  const { sidebar } = parts(page), row = sidebar.getByRole('group', { name: 'Project /atlas' }); // Folded while idle.
  const notice = page.getByRole('button', { name: 'Dismiss session notice' });
  const poll = async () => { await page.waitForResponse('**/api/monitor'); await page.waitForResponse('**/api/monitor'); };
  await expect(sidebar.getByRole('button', { name: /^My own task/ })).toBeVisible();
  await expect(row).toHaveCount(0);
  marks.delete('build');
  await expect(row).toBeVisible();
  await poll();
  if (state === 'running') {
    // The end of the turn it began for the team is not news.
    build.state = 'idle';
    await poll();
    expect(await notice.count()).toBe(0);
  }
  build.state = 'running';
  await poll();
  build.state = 'idle';
  await expect(page.getByRole('status').filter({ has: notice })).toContainText('Build page');
});

for (const [name, width] of [['a wide window', 1280], ['a 390px window', 390]]) {
  test(`a member's session opened from the team survives a reload and leads back in ${name}`, async ({ page, gate }) => {
    await page.setViewportSize({ width, height: 800 });
    const { id, mark } = await setup(page, gate);
    mark();
    gate.teamStore.addMessage({ teamId: id, from: gate.teamStore.members(id)[0].id, kind: 'message', text: 'The page is ready.', serverId: gate.claudeId, sessionId: 'build' });
    // Full mode has the way into a session on each message.
    expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: false } })).ok()).toBe(true);
    await watch(page);
    const { sidebar, row } = parts(page), back = page.getByRole('button', { name: 'Return to Atlas', exact: true });
    await openTeamAndReload(page, gate, id);
    await page.getByRole('article').filter({ hasText: 'The page is ready.' }).getByRole('button', { name: 'Open session' }).click();
    const title = page.getByRole('heading', { name: 'Build page', level: 1 });
    await expect(title).toBeVisible();
    await expect(back).toBeVisible();

    await page.reload();
    await expect(title).toBeVisible();
    await expect(back).toBeVisible();
    if (width > 390) await expect(back).toHaveText('Atlas');
    else await page.getByRole('button', { name: 'Open sidebar' }).click();
    // The team is selected in place of the session.
    await expect(row).toHaveAttribute('aria-current', 'true');
    await expect(sidebar.getByRole('button', { name: /^My own task/ })).toBeVisible();
    await expect(sidebar.locator('.monitor-session[aria-current]')).toHaveCount(0);
    expect(await page.evaluate(() => window.__seen)).toEqual([]);
    if (width <= 390) await page.getByRole('button', { name: 'Close sidebar' }).click();
    await page.getByRole('button', { name: 'Session details' }).click();
    await expect(page.getByRole('dialog', { name: 'Session details' }).getByRole('button', { name: /[Pp]in/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Session details' })).toBeFocused();

    await back.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${gate.origin}/#team/${id}`);
    await expect(title).toHaveCount(0);
  });
}

test('without marks from an older Gate the sessions are listed and counted as before', async ({ page, gate }) => {
  delete (await setup(page, gate)).monitor.teamSessions;
  // An older Gate names the sessions its teams work in, but not in the monitor,
  // and does not count native member-session waits in team needsUser.
  await page.route('**/api/teams', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const list = await response.json();
    await route.fulfill({ response, json: { ...list, sessions: [JSON.stringify([gate.claudeId, 'build'])],
      teams: list.teams.map(({ waitingSessions: _w, ...entry }) => ({ ...entry, running: 1, needsUser: 0 })) } });
  });
  await page.reload();
  const { sidebar, row, filter } = parts(page);
  await expect(row).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /^Build page/ })).toBeVisible();
  await expect(filter('Running')).toHaveText(/2$/);
  await expect(filter('Needs you')).toHaveText(/1$/);
});

// From here on the Gate itself says which sessions belong to a team. Only the native sessions are made up.
async function real(page, gate) {
  const states = { solo: 'idle', build: 'running', next: 'idle' }, names = { solo: 'My own task', build: 'Build page', next: 'Next page' };
  for (const id of Object.keys(states)) gate.secondary.sessions.set(id, session(id, names[id], id === 'solo' ? '/repo' : '/atlas', states[id]));
  await gate.open(page);
  const headers = { Origin: gate.origin }, store = gate.teamStore;
  const ok = async (request) => { const response = await request; expect(response.ok(), await response.text()).toBe(true); };
  // The second tool of the fixture announces no changes, but a saved preference makes the Gate read all of them again.
  const set = async (id, state) => {
    if (id) gate.secondary.sessions.get(id).state = state;
    // Two monitor polls take about six seconds, right when Node closes idle sockets.
    // Finish this test request's connection before waiting so the next write starts fresh.
    await ok(page.request.put(`${gate.origin}/api/preferences/simple-mode`, {
      headers: { ...headers, Connection: 'close' }, data: { enabled: true },
    }));
    await page.waitForResponse('**/api/monitor');
    await page.waitForResponse('**/api/monitor');
  };
  const { id: teamId } = store.createTeam('Atlas', 'Ship', [{ handle: 'Kai', role: 'lead', duty: '', serverId: gate.claudeId, cwd: '/atlas' }]);
  store.updateTeam(teamId, { paused: true });
  const [{ id: memberId }] = store.members(teamId);
  const use = (sessionId) => ok(page.request.put(`${gate.origin}/api/teams/${teamId}/members/${memberId}/session`, { headers, data: { sessionId } }));
  const turn = (sessionId, status) => {
    const task = store.createTask(teamId, 'Build it', 40);
    const { id } = store.addDelivery({ teamId, taskId: task.id, memberId, purpose: 'work', event: 'Build it' });
    store.updateDelivery(id, { status, serverId: gate.claudeId, sessionId, startedAt: Date.now() });
    store.updateTask(task.id, status === 'done' ? { phase: 'done', finishedAt: Date.now() } : { phase: 'working' });
  };
  const read = async (path) => (await page.request.get(`${gate.origin}/api/${path}`)).json();
  const marks = async () => Object.fromEntries((await read('monitor')).servers.find(({ id }) => id === gate.claudeId).sessions.map((entry) => [entry.id, entry.teamId]));
  return { teamId, headers, set, use, turn, read, marks, ok };
}

test('with the marks of the Gate, earlier work of a session never hides a busy team', async ({ page, gate }) => {
  const { teamId, headers, set, use, turn, read, marks, ok } = await real(page, gate);
  expect((await read('monitor')).teamSessions).toBe(true);
  // Build finished work for the team, which then went on in another session that is hidden.
  await use('build');
  turn('build', 'done');
  await set('build', 'idle');
  expect((await marks()).build).toBe(teamId);
  await use('next');
  turn('next', 'running');
  await ok(page.request.post(`${gate.origin}/api/servers/${gate.claudeId}/sessions/next/archive`, { headers, data: { name: 'Next page', cwd: '/atlas' } }));
  await set('next', 'running');
  await page.reload();
  const { sidebar, row, filter, header } = parts(page);
  await expect(sidebar.getByRole('group', { name: 'Project /atlas' })).toBeVisible();
  await expect(row).toBeVisible();
  // The state that misled the page before.
  expect(await marks()).toEqual({ solo: undefined, build: undefined });
  const list = await read('teams');
  expect(list.teams[0].running).toBe(1);
  expect(list.sessions.sort()).toEqual(['build', 'next'].map((id) => JSON.stringify([gate.claudeId, id])));
  await expect(filter('Running')).toHaveText(/1$/);
  await header('Running sessions and teams').click();
  await expect(page.getByRole('dialog', { name: 'Running sessions and teams' }).getByRole('button', { name: /^Atlas 1 working/ })).toBeVisible();
});

test('with the marks of the Gate, a session that left its team announces new work', async ({ page, gate }) => {
  test.slow(); // Every step waits for the page to read the monitor twice.
  const { teamId, set, use, turn, read, marks } = await real(page, gate);
  await use('build');
  turn('build', 'done');
  await page.reload();
  const { sidebar } = parts(page), group = sidebar.getByRole('group', { name: 'Project /atlas' });
  const notice = page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Dismiss session notice' }) });
  await expect(group).toBeVisible(); // For the other session there.
  await set('build', 'idle');
  expect((await marks()).build).toBe(teamId);
  expect(await notice.count()).toBe(0);
  await use('next');
  await set();
  expect(await marks()).toEqual({ solo: undefined, build: undefined, next: teamId });
  expect(await notice.count()).toBe(0);
  expect((await read('teams')).sessions).toEqual([JSON.stringify([gate.claudeId, 'build'])]);
  for (const id of ['build', 'solo']) {
    await set(id, 'running');
    await set(id, 'idle');
    await expect(notice).toContainText(id === 'build' ? 'Build page' : 'My own task');
    await notice.getByRole('button', { name: 'Dismiss session notice' }).click();
    await expect(notice).toHaveCount(0);
  }
});

test('scheduled prompts name a session of a team without a way into it', async ({ page, gate }) => {
  const { set, use } = await real(page, gate);
  // The fixture's second tool cannot hold schedules.
  await page.route('**/api/schedules', (route) => route.fulfill({ json: { unavailable: [], schedules: ['solo', 'build'].map((id) => ({ id, serverId: gate.claudeId, sessionId: id,
    lastSessionId: null, prompt: `Look at ${id}`, cwd: '/repo', time: '09:00', timeZone: 'UTC', weekday: null, intervalSeconds: null, nextRunAt: null, lastRunAt: null, lastStatus: null, lastError: null })) } }));
  await use('build');
  await set();
  await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const list = page.getByRole('dialog', { name: 'Scheduled prompts' });
  const entry = (id) => list.getByRole('listitem').filter({ hasText: `Look at ${id}` }), open = page.getByRole('menuitem', { name: 'Open session' });
  const menu = (id) => entry(id).getByRole('button', { name: `More for Look at ${id}` }).click();
  await expect(entry('build')).toContainText('Build page');
  await menu('build');
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible();
  await expect(open).toHaveCount(0);
  await page.keyboard.press('Escape');
  await menu('solo');
  await expect(open).toBeVisible();
  await page.keyboard.press('Escape');
  // It is the user's own again.
  await use('next');
  await expect(async () => {
    await menu('build');
    try { await expect(open).toBeVisible({ timeout: 500 }); } finally { await page.keyboard.press('Escape'); }
  }).toPass({ timeout: 15_000 });
});
