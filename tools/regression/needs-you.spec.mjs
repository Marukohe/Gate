import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// The lead asks the given questions in its first turn and stays quiet afterwards.
function askingLead(native, questions) {
  const original = native.request.bind(native);
  const threads = new Map();
  native.request = (method, params) => {
    if (method === 'thread/start') {
      const thread = { id: `lead-${threads.size + 1}`, name: '', cwd: params.cwd, updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true };
      threads.set(thread.id, { thread, items: [], turns: [] });
      return { thread };
    }
    const entry = threads.get(params?.threadId);
    if (!entry) return original(method, params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: entry.thread };
    if (method === 'thread/items/list') return { data: [...entry.items].reverse().map((item) => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: entry.turns.slice(-1), nextCursor: null };
    if (method === 'thread/name/set') return {};
    if (method !== 'turn/start') throw new Error('Unexpected RPC: ' + method);
    const prompt = params.input.find(({ type }) => type === 'text').text;
    const turn = { id: `turn-${entry.turns.length + 1}`, status: 'completed' };
    const actions = entry.turns.length ? [{ type: 'finish' }] : questions.map((text) => ({ type: 'ask_user', text, options: ['Yes', 'No'] }));
    entry.turns.push(turn);
    entry.items.push({ id: `user-${turn.id}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
      { id: `agent-${turn.id}`, type: 'agentMessage', text: '```gate-team\n' + JSON.stringify({ say: '', actions }) + '\n```' });
    return { turn };
  };
}

async function createTeam(page, gate, name) {
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name, goal: 'Ship', members: ['lead', 'developer'].map((role) => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })) } });
  expect(created.status()).toBe(201);
  const url = `${gate.origin}/api/teams/${(await created.json()).id}`;
  const answerId = async (id) => expect((await page.request.post(`${url}/messages/${id}/answer`, { headers, data: { text: 'Yes' } })).status()).toBe(204);
  return {
    say: async (text) => expect((await page.request.post(url + '/messages', { headers, data: { text } })).status()).toBe(201),
    pause: async () => expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true),
    // Questions on the newest page of messages.
    questions: async () => (await (await page.request.get(url)).json()).messages.filter(({ kind }) => kind === 'question'),
    answerId,
    answer: async (question) => {
      const { messages } = await (await page.request.get(url)).json();
      await answerId(messages.find(({ kind, text }) => kind === 'question' && text === question).id);
    },
  };
}

const parts = (page) => {
  const teams = page.getByRole('navigation', { name: 'Teams', includeHidden: true });
  return {
    teams, filter: page.getByRole('button', { name: 'Needs you', exact: true }),
    running: page.getByRole('button', { name: 'Running', exact: true }),
    header: page.getByRole('button', { name: 'Sessions and teams needing you', exact: true }),
    sessions: page.locator('.monitor-session'), empty: page.getByText(/^No sessions need your attention/),
  };
};

function sessionWaits(gate, waiting) {
  gate.native.thread.status = waiting ? { type: 'active', activeFlags: ['waitingOnApproval'] } : { type: 'idle' };
  gate.native.peer.emit('event', { method: 'thread/status/changed', params: { threadId: 'native', status: gate.native.thread.status } });
}

test('Needs you counts a team with several questions once and keeps it in the filter', async ({ page, gate }) => {
  askingLead(gate.native, ['Use **CSV** for the export?', 'Ship it today?']);
  await gate.open(page);
  const { teams, filter, running, header, sessions, empty } = parts(page);
  await createTeam(page, gate, 'Quiet');
  const core = await createTeam(page, gate, 'Core');
  await expect(teams.getByRole('button', { name: 'Quiet' })).toBeVisible();
  await expect(filter).toHaveText(/0$/);
  await core.say('Add an export');

  // Only a team waits.
  await expect(teams).toContainText('2 need you');
  await expect(filter).toHaveText(/1$/);
  await expect(header).toHaveText(/1$/);
  await expect(running).toHaveText(/0$/);
  const place = await filter.boundingBox();
  await filter.click();
  await expect(teams.getByRole('button', { name: /^Core/ })).toBeVisible();
  await expect(teams.getByRole('button', { name: 'Quiet' })).toHaveCount(0);
  await expect(sessions).toHaveCount(0);
  await expect(empty).toHaveCount(0);

  // A team and a session wait.
  sessionWaits(gate, true);
  await expect(filter).toHaveText(/2$/);
  await expect(header).toHaveText(/2$/);
  await expect(sessions).toHaveCount(1);
  await expect(teams.getByRole('button', { name: /^Core/ })).toBeVisible();

  // One answer leaves the team waiting; the last one clears it.
  await core.answer('Ship it today?');
  await expect(teams).toContainText('1 needs you');
  await expect(filter).toHaveText(/2$/);
  await core.answer('Use **CSV** for the export?');
  await expect(filter).toHaveText(/1$/);
  await expect(teams).toHaveCount(0);
  // Only a session waits.
  await expect(sessions).toHaveCount(1);
  sessionWaits(gate, false);
  await expect(filter).toHaveText(/0$/);
  await expect(header).toHaveText(/0$/);
  await expect(empty).toBeVisible();

  // The button stays under the pointer while team rows come and go.
  expect(await filter.boundingBox()).toEqual(place);
  await filter.click();
  await expect(teams.getByRole('button', { name: 'Quiet' })).toBeVisible();
  await running.click();
  await expect(teams.getByRole('button', { name: 'Quiet' })).toBeVisible();
});

for (const [name, width] of [['a closed sidebar', 1280], ['a 390px window', 390]]) {
  test(`the header lists waiting teams with ${name}`, async ({ page, gate }) => {
    askingLead(gate.native, ['Use **CSV** for the export?', 'Ship it today? ' + 'There are more details to read. '.repeat(8)]);
    await page.setViewportSize({ width, height: 800 });
    await gate.open(page);
    const { header } = parts(page);
    if (width > 390) await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Sessions', exact: true })).toBeHidden();
    const core = await createTeam(page, gate, 'Core');
    await core.say('Add an export');
    await expect(header).toHaveText(/1$/);
    sessionWaits(gate, true);
    await expect(header).toHaveText(/2$/);

    await header.click();
    const panel = page.getByRole('dialog', { name: 'Sessions and teams needing you', exact: true });
    const team = panel.getByRole('button', { name: /^Core 2 questions Ship it today\?/ });
    await expect(team).toBeVisible();
    await expect(panel.getByRole('button', { name: /^Review / })).toBeVisible();
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await team.click();
    await expect(panel).toBeHidden();
    await expect(page.getByRole('main', { name: 'Core' }).or(page.getByRole('log', { name: 'Group messages' })).first()).toBeVisible();

    // Answer while another conversation is open and the sidebar is out of sight.
    await page.goBack();
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
    sessionWaits(gate, false);
    await expect(header).toHaveText(/1$/);
    await core.answer('Use **CSV** for the export?');
    await header.click();
    await expect(panel.getByRole('button', { name: /^Core 1 question Ship it today\?/ })).toBeVisible();
    await core.answer(('Ship it today? ' + 'There are more details to read. '.repeat(8)).trim());
    await expect(panel.getByText('Nothing needs you.', { exact: true })).toBeVisible();
    await expect(header).toHaveText(/0$/);
  });
}

test('the header previews only questions that are still open after an answer from another browser', async ({ page, other, gate }) => {
  askingLead(gate.native, ['Use **CSV** for the export?', 'Ship it today?']);
  await gate.open(page);
  const { teams, header } = parts(page);
  const core = await createTeam(page, gate, 'Core');
  await core.say('Add an export');
  await expect(teams).toContainText('2 need you');
  const preview = (name) => page.getByRole('button', { name, exact: true });

  // The other browser answers the newest question while this one has the list open.
  await header.click();
  await expect(preview('Core 2 questions Ship it today?')).toBeVisible();
  await gate.open(other);
  await parts(other).teams.getByRole('button', { name: /^Core/ }).click();
  const latest = other.getByRole('log', { name: 'Group messages' }).locator('article').filter({ hasText: 'Ship it today?' });
  await latest.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(preview('Core 1 question Use CSV for the export?')).toBeVisible();

  // A fresh page has never opened the team.
  await page.reload();
  await expect(header).toHaveText(/1$/);
  await header.click();
  await expect(preview('Core 1 question Use CSV for the export?')).toBeVisible();
  await page.keyboard.press('Escape');

  // Without a confirmed question the row stays general.
  gate.native.beforeApi = (req, res, next) => /^\/teams\/[^/]+$/.test(req.path) ? res.status(500).json({ error: 'Unavailable' }) : next();
  const failed = page.waitForResponse((response) => response.status() === 500 && response.url().includes('/api/teams/'));
  await header.click();
  await failed;
  await expect(preview('Core 1 question Waiting for your answer')).toBeVisible();
  await expect(page.getByText('Ship it today?')).toHaveCount(0);
});

test('the header trusts only fresh data once the questions have left the newest page', async ({ page, gate }) => {
  test.setTimeout(60_000);
  askingLead(gate.native, ['Use **CSV** for the export?', 'Ship it today?']);
  await gate.open(page);
  const { teams, header } = parts(page);
  const core = await createTeam(page, gate, 'Core');
  await core.say('Add an export');
  await expect(teams).toContainText('2 need you');
  const preview = (name) => page.getByRole('button', { name, exact: true });
  // Load the page that holds both questions, in the list and on the team page.
  await header.click();
  await expect(preview('Core 2 questions Ship it today?')).toBeVisible();
  await page.keyboard.press('Escape');
  const open = teams.getByRole('button', { name: /^Core/ });
  const log = page.getByRole('log', { name: 'Group messages' });
  await open.click();
  await expect(log.getByText('Ship it today?').first()).toBeVisible();

  const questions = await core.questions();
  await core.pause();
  for (let i = 0; i < 205; i++) await core.say(`Note ${i}`);
  await expect(log.getByText('Note 204', { exact: true })).toBeVisible();
  await page.goBack();
  await expect(header).toBeVisible();
  await core.answerId(questions.find(({ text }) => text === 'Ship it today?').id);
  await expect(teams).toContainText('1 needs you');
  expect(await core.questions()).toEqual([]);

  // Serve the detail as an older and as a current Gate does.
  const serve = (list) => { gate.native.beforeApi = (req, res, next) => {
    if (/^\/teams\/[^/]+$/.test(req.path)) {
      const json = res.json.bind(res);
      res.json = (detail) => json({ ...detail, questions: list });
    }
    next();
  }; };
  for (const [list, text] of [[undefined, 'Waiting for your answer'],
    [questions.filter(({ text }) => text !== 'Ship it today?'), 'Use CSV for the export?']]) {
    serve(list);
    const read = page.waitForResponse((response) => /\/api\/teams\/[^/]+$/.test(response.url()));
    await header.click();
    await (await read).finished();
    await expect(preview(`Core 1 question ${text}`)).toBeVisible();
    await expect(page.getByRole('dialog').getByText('Ship it today?')).toHaveCount(0);
    await page.keyboard.press('Escape');
  }
});

test('a team question sends one notification while the counts follow it', async ({ page, gate }) => {
  askingLead(gate.native, ['Ship it today?']);
  await page.addInitScript(() => {
    window.sent = [];
    window.Notification = class { static permission = 'granted'; constructor(title) { window.sent.push(title); } close() {} };
    localStorage.setItem('gate-desktop-notifications', 'true');
  });
  await gate.open(page);
  const { filter, header } = parts(page);
  const core = await createTeam(page, gate, 'Core');
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Core/ })).toBeVisible();
  await core.say('Add an export');
  await expect(header).toHaveText(/1$/);
  await filter.click();
  await filter.click();
  await page.waitForResponse((response) => response.url().endsWith('/api/monitor'));
  expect(await page.evaluate(() => window.sent)).toEqual(['Core']);
});
