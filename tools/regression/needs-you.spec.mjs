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
  await expect(teams).toContainText('2 questions');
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
  await expect(teams).toContainText('1 question');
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
  // Running lists teams at work only.
  await running.click();
  await expect(teams).toHaveCount(0);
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

test('the header previews only questions that are still open after an answer from another client', async ({ page, gate }) => {
  askingLead(gate.native, ['Use **CSV** for the export?', 'Ship it today?']);
  await gate.open(page);
  const { teams, header } = parts(page);
  const core = await createTeam(page, gate, 'Core');
  await core.say('Add an export');
  await expect(teams).toContainText('2 questions');
  const preview = (name) => page.getByRole('button', { name, exact: true });

  // Another client answers the newest question while the list is open here.
  await header.click();
  await expect(preview('Core 2 questions Ship it today?')).toBeVisible();
  await core.answer('Ship it today?');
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
  await expect(teams).toContainText('2 questions');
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
  await expect(teams).toContainText('1 question');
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

test('a member waiting in its native session counts once in Needs you, previews who is waiting, and clears on answer', async ({ page, gate }) => {
  const original = gate.native.request.bind(gate.native);
  const memberThread = { id: 'kit-session', name: 'Kit work', cwd: '/repo', updatedAt: 1700000001, status: { type: 'idle' }, canAcceptDirectInput: true };
  const leadThreads = new Map();
  gate.native.request = (method, params) => {
    if (method === 'thread/list') {
      const base = original(method, params);
      return { ...base, data: [...base.data, memberThread] };
    }
    if (method === 'thread/start') {
      const thread = { id: `lead-${leadThreads.size + 1}`, name: '', cwd: params.cwd, updatedAt: 1700000002, status: { type: 'idle' }, canAcceptDirectInput: true };
      leadThreads.set(thread.id, { thread, items: [], turns: [] });
      return { thread };
    }
    if (params?.threadId === memberThread.id) {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: memberThread };
      if (method === 'thread/items/list') return { data: [], nextCursor: null };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/name/set') return {};
    }
    const lead = leadThreads.get(params?.threadId);
    if (!lead) return original(method, params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: lead.thread };
    if (method === 'thread/items/list') return { data: [...lead.items].reverse().map((item) => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: lead.turns.slice(-1), nextCursor: null };
    if (method === 'thread/name/set') return {};
    if (method === 'turn/start') {
      const prompt = params.input.find(({ type }) => type === 'text').text;
      const turn = { id: `turn-${lead.turns.length + 1}`, status: 'completed' };
      const actions = lead.turns.length ? [{ type: 'finish' }] : [{ type: 'ask_user', text: 'Use **CSV** for the export?', options: ['Yes', 'No'] }];
      lead.turns.push(turn);
      lead.items.push(
        { id: `user-${turn.id}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
        { id: `agent-${turn.id}`, type: 'agentMessage', text: '```gate-team\n' + JSON.stringify({ say: '', actions }) + '\n```' },
      );
      return { turn };
    }
    return original(method, params);
  };

  await page.addInitScript(() => {
    window.sent = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) { window.sent.push({ title, body: options?.body ?? '' }); }
      close() {}
    };
    localStorage.setItem('gate-desktop-notifications', 'true');
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Core',
      goal: 'Ship',
      members: [
        { handle: 'Claude', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'Kit', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id: teamId } = await created.json();
  const detail = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
  const kit = detail.members.find((member) => member.handle === 'Kit');
  expect((await page.request.put(`${gate.origin}/api/teams/${teamId}/members/${kit.id}/session`, {
    headers,
    data: { sessionId: memberThread.id },
  })).status()).toBe(204);

  const setKitWaiting = (waiting) => {
    memberThread.status = waiting ? { type: 'active', activeFlags: ['waitingOnApproval'] } : { type: 'idle' };
    gate.native.peer.emit('event', { method: 'thread/status/changed', params: { threadId: memberThread.id, status: memberThread.status } });
  };

  const { teams, filter, header, sessions } = parts(page);
  await expect(teams.getByRole('button', { name: /^Core/ })).toBeVisible();
  await expect(filter).toHaveText(/0$/);
  await expect(header).toHaveText(/0$/);

  // 1. Member starts waiting in its own session: counted once, not double-counted as a standalone session.
  setKitWaiting(true);
  await expect(teams).toContainText('1 question');
  await expect(filter).toHaveText(/1$/);
  await expect(header).toHaveText(/1$/);
  await filter.click();
  await expect(teams.getByRole('button', { name: /^Core/ })).toBeVisible();
  await expect(sessions).toHaveCount(0);
  await filter.click();

  await header.click();
  const panel = page.getByRole('dialog', { name: 'Sessions and teams needing you', exact: true });
  const waitRow = panel.getByRole('button', { name: 'Core 1 question @Kit is waiting for an answer in its session', exact: true });
  await expect(waitRow).toBeVisible();
  await expect(panel.getByRole('button', { name: /Kit work/ })).toHaveCount(0);

  // Clicking opens the team where the chat notice has Open session.
  await waitRow.click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole('log', { name: 'Group messages' }).getByRole('button', { name: 'Open session' })).toBeVisible();

  // Notification fired once; switching conversations and reloading must not repeat it.
  await page.goBack();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(header).toHaveText(/1$/);
  expect(await page.evaluate(() => window.sent)).toEqual([
    { title: 'Core', body: 'Team · Needs you · @Kit is waiting for an answer in its session' },
  ]);
  await page.reload();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(header).toHaveText(/1$/);
  expect(await page.evaluate(() => window.sent)).toEqual([]);

  // 2. Coexisting group question: team still counts once, badge shows 2 questions, preview shows group question first.
  expect((await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: 'Add an export' } })).status()).toBe(201);
  await expect(teams).toContainText('2 questions');
  await expect(filter).toHaveText(/1$/);
  await expect(header).toHaveText(/1$/);
  await header.click();
  await expect(panel.getByRole('button', { name: 'Core 2 questions Use CSV for the export?', exact: true })).toBeVisible();

  // Answering the group question drops badge to 1 question and switches preview back to @Kit.
  const { messages } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
  const groupQuestion = messages.find(({ kind, payload }) => kind === 'question' && payload.open);
  expect((await page.request.post(`${gate.origin}/api/teams/${teamId}/messages/${groupQuestion.id}/answer`, { headers, data: { text: 'Yes' } })).status()).toBe(204);
  await expect(panel.getByRole('button', { name: 'Core 1 question @Kit is waiting for an answer in its session', exact: true })).toBeVisible();
  await expect(header).toHaveText(/1$/);

  // 3. Older Gate without waitingSessions keeps the general fallback.
  await page.keyboard.press('Escape');
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && (req.path === '/teams' || req.path === `/teams/${teamId}`)) {
      const json = res.json.bind(res);
      res.json = (body) => {
        if (req.path === '/teams') {
          return json({ ...body, teams: body.teams.map(({ waitingSessions: _w, ...rest }) => rest) });
        }
        const { waitingSessions: _w, ...rest } = body;
        return json(rest);
      };
    }
    next();
  };
  await page.reload();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(header).toHaveText(/1$/);
  await header.click();
  await expect(panel.getByRole('button', { name: 'Core 1 question Waiting for your answer', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  gate.native.beforeApi = null;

  // 4. Answering @Kit's session wait clears Needs you immediately.
  setKitWaiting(false);
  await expect(filter).toHaveText(/0$/);
  await expect(header).toHaveText(/0$/);
  await header.click();
  await expect(panel.getByText('Nothing needs you.', { exact: true })).toBeVisible();
});

test('sidebar team row tracks active waiting members in order, prefers group questions, and restores prior text after reload', async ({ page, gate }) => {
  const original = gate.native.request.bind(gate.native);
  const kitThread = { id: 'kit-w', name: 'Kit work', cwd: '/repo', updatedAt: 1700000001, status: { type: 'idle' }, canAcceptDirectInput: true };
  const rexThread = { id: 'rex-w', name: 'Rex work', cwd: '/repo', updatedAt: 1700000002, status: { type: 'idle' }, canAcceptDirectInput: true };
  const kit2Thread = { id: 'kit-w2', name: 'Kit build', cwd: '/repo', updatedAt: 1700000003, status: { type: 'idle' }, canAcceptDirectInput: true };
  const rex2Thread = { id: 'rex-w2', name: 'Rex build', cwd: '/repo', updatedAt: 1700000004, status: { type: 'idle' }, canAcceptDirectInput: true };
  const memberThreads = new Map([kitThread, rexThread, kit2Thread, rex2Thread].map((t) => [t.id, t]));
  const leadThreads = new Map();
  gate.native.request = (method, params) => {
    if (method === 'thread/list') {
      const base = original(method, params);
      return { ...base, data: [...base.data, ...memberThreads.values()] };
    }
    if (method === 'thread/start') {
      const thread = { id: `lead-${leadThreads.size + 1}`, name: '', cwd: params.cwd, updatedAt: 1700000005, status: { type: 'idle' }, canAcceptDirectInput: true };
      leadThreads.set(thread.id, { thread, items: [], turns: [] });
      return { thread };
    }
    const member = memberThreads.get(params?.threadId);
    if (member) {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: member };
      if (method === 'thread/items/list' || method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/name/set') return {};
    }
    const lead = leadThreads.get(params?.threadId);
    if (!lead) return original(method, params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: lead.thread };
    if (method === 'thread/items/list') return { data: [...lead.items].reverse().map((item) => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: lead.turns.slice(-1), nextCursor: null };
    if (method === 'thread/name/set') return {};
    if (method === 'turn/start') {
      const prompt = params.input.find(({ type }) => type === 'text').text;
      const turn = { id: `turn-${lead.turns.length + 1}`, status: 'completed' };
      const actions = lead.turns.length ? [{ type: 'finish' }] : [{ type: 'ask_user', text: 'Use **CSV** for the export?', options: ['Yes', 'No'] }];
      lead.turns.push(turn);
      lead.items.push(
        { id: `user-${turn.id}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
        { id: `agent-${turn.id}`, type: 'agentMessage', text: '```gate-team\n' + JSON.stringify({ say: '', actions }) + '\n```' },
      );
      return { turn };
    }
    return original(method, params);
  };

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const makeTeam = async (name, kitId, rexId) => {
    const created = await page.request.post(gate.origin + '/api/teams', {
      headers,
      data: {
        name,
        goal: 'Ship',
        members: [
          { handle: 'Claude', role: 'lead', duty: '', serverId, cwd: '/repo' },
          { handle: 'Kit', role: 'developer', duty: '', serverId, cwd: '/repo' },
          { handle: 'Rex', role: 'reviewer', duty: '', serverId, cwd: '/repo' },
        ],
      },
    });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const detail = await (await page.request.get(`${gate.origin}/api/teams/${id}`)).json();
    for (const [handle, sessionId] of [['Kit', kitId], ['Rex', rexId]]) {
      const m = detail.members.find((entry) => entry.handle === handle);
      expect((await page.request.put(`${gate.origin}/api/teams/${id}/members/${m.id}/session`, {
        headers,
        data: { sessionId },
      })).status()).toBe(204);
    }
    return id;
  };

  const setWaiting = (thread, waiting) => {
    thread.status = waiting ? { type: 'active', activeFlags: ['waitingOnApproval'] } : { type: 'idle' };
    gate.native.peer.emit('event', { method: 'thread/status/changed', params: { threadId: thread.id, status: thread.status } });
  };

  // Team 1: starts with a real message and exercises Kit/Rex waits + coexisting group question.
  const coreId = await makeTeam('Core', kitThread.id, rexThread.id);
  // Team 2 (paused): starts with a prior message and exercises pure wait start/end + reload restoring that message.
  const buildId = await makeTeam('Build', kit2Thread.id, rex2Thread.id);
  expect((await page.request.put(`${gate.origin}/api/teams/${buildId}`, { headers, data: { paused: true } })).ok()).toBe(true);
  expect((await page.request.post(`${gate.origin}/api/teams/${buildId}/messages`, { headers, data: { text: 'Check the build' } })).status()).toBe(201);

  const { teams, filter, header } = parts(page);
  const coreRow = teams.getByRole('button', { name: /^Core/ });
  const buildRow = teams.getByRole('button', { name: /^Build/ });
  const panel = page.getByRole('dialog', { name: 'Sessions and teams needing you', exact: true });
  await expect(coreRow.locator('.team-said')).toHaveText('What should the team do?');
  await expect(buildRow.locator('.team-said')).toHaveText('You: Check the build');

  // 1. Kit starts waiting, then Rex starts waiting; both sidebar and header use the same text.
  setWaiting(kitThread, true);
  await expect(coreRow.locator('.team-said')).toHaveText('@Kit is waiting for an answer in its session');
  await expect(coreRow).toContainText('1 question');
  setWaiting(rexThread, true);
  await expect(coreRow.locator('.team-said')).toHaveText('@Kit and @Rex are waiting for an answer in their sessions');
  await expect(coreRow).toContainText('2 questions');
  await expect(filter).toHaveText(/1$/);

  await header.click();
  await expect(panel.getByRole('button', { name: 'Core 2 questions @Kit and @Rex are waiting for an answer in their sessions', exact: true })).toBeVisible();

  // 2. Answering Rex first leaves Kit waiting: sidebar must switch to @Kit, never stay on @Rex.
  setWaiting(rexThread, false);
  await expect(coreRow.locator('.team-said')).toHaveText('@Kit is waiting for an answer in its session');
  await expect(coreRow).toContainText('1 question');
  await expect(panel.getByRole('button', { name: 'Core 1 question @Kit is waiting for an answer in its session', exact: true })).toBeVisible();

  // 3. Group question coexists with waiting sessions: group question shows first even when Rex waits again after it.
  expect((await page.request.post(`${gate.origin}/api/teams/${coreId}/messages`, { headers, data: { text: 'Add an export' } })).status()).toBe(201);
  await expect(coreRow).toContainText('2 questions');
  await expect(coreRow.locator('.team-said')).toHaveText('Claude: Use CSV for the export?');
  await expect(panel.getByRole('button', { name: 'Core 2 questions Use CSV for the export?', exact: true })).toBeVisible();

  setWaiting(rexThread, true);
  await expect(coreRow).toContainText('3 questions');
  await expect(coreRow.locator('.team-said')).toHaveText('Claude: Use CSV for the export?');
  await expect(panel.getByRole('button', { name: 'Core 3 questions Use CSV for the export?', exact: true })).toBeVisible();

  // Answering the group question switches both sidebar and header back to the live waiting list.
  const { messages } = await (await page.request.get(`${gate.origin}/api/teams/${coreId}`)).json();
  const groupQuestion = messages.find(({ kind, payload }) => kind === 'question' && payload.open);
  expect((await page.request.post(`${gate.origin}/api/teams/${coreId}/messages/${groupQuestion.id}/answer`, { headers, data: { text: 'Yes' } })).status()).toBe(204);
  await expect(coreRow).toContainText('2 questions');
  await expect(coreRow.locator('.team-said')).toHaveText('@Kit and @Rex are waiting for an answer in their sessions');
  await expect(panel.getByRole('button', { name: 'Core 2 questions @Kit and @Rex are waiting for an answer in their sessions', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // 4. Finish both waits on Core and Build (with no intervening group message on Build), then reload.
  setWaiting(kit2Thread, true);
  await expect(buildRow.locator('.team-said')).toHaveText('@Kit is waiting for an answer in its session');
  setWaiting(rex2Thread, true);
  await expect(buildRow.locator('.team-said')).toHaveText('@Kit and @Rex are waiting for an answer in their sessions');
  setWaiting(rex2Thread, false);
  await expect(buildRow.locator('.team-said')).toHaveText('@Kit is waiting for an answer in its session');
  setWaiting(kit2Thread, false);
  await expect(buildRow.locator('.team-said')).toHaveText('You: Check the build');

  setWaiting(rexThread, false);
  await expect(coreRow.locator('.team-said')).toHaveText('@Kit is waiting for an answer in its session');
  setWaiting(kitThread, false);
  await expect(filter).toHaveText(/0$/);
  await expect(header).toHaveText(/0$/);
  await expect(coreRow.locator('.team-said')).not.toContainText('waiting for an answer');
  await expect(buildRow.locator('.team-said')).toHaveText('You: Check the build');

  // Reloading after all waits end still restores the pre-wait message, never a stale waiting notice.
  await page.reload();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(buildRow.locator('.team-said')).toHaveText('You: Check the build');
  await expect(coreRow.locator('.team-said')).not.toContainText('waiting for an answer');

  // 5. Older Gate without waitingSessions keeps displaying its legacy last notice unchanged.
  const legacyText = '@Rex is waiting for an answer inside its session. Open the session to reply.';
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path === '/teams') {
      const json = res.json.bind(res);
      res.json = (body) => json({
        ...body,
        teams: body.teams.map(({ waitingSessions: _w, ...entry }) => entry.id === buildId
          ? { ...entry, needsUser: 0, last: { id: 999, from: 'gate', kind: 'system', text: legacyText, createdAt: Date.now() } }
          : entry),
      });
    }
    next();
  };
  await page.reload();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(buildRow.locator('.team-said')).toHaveText(`Gate: ${legacyText}`);
});
