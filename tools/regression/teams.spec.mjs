import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Answers each member's native turn with the block a real tool would write.
function script(native, reply) {
  const original = native.request.bind(native);
  const threads = new Map();
  native.request = (method, params) => {
    const thread = threads.get(params?.threadId);
    if (method === 'thread/start') {
      native.calls.push({ method, params });
      const created = { id: `member-${threads.size + 1}`, name: '', cwd: params.cwd, updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true };
      threads.set(created.id, { thread: created, items: [], turns: [] });
      return { thread: created };
    }
    if (!thread) return original(method, params);
    native.calls.push({ method, params });
    if (method === 'thread/read' || method === 'thread/resume') return { thread: thread.thread };
    if (method === 'thread/items/list') return { data: [...thread.items].reverse().map(item => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: thread.turns.slice(-1), nextCursor: null };
    if (method === 'thread/name/set') { thread.thread.name = params.name; return {}; }
    if (method !== 'turn/start') throw new Error('Unexpected RPC: ' + method);
    const prompt = params.input.find(({ type }) => type === 'text').text;
    thread.member = /You are @(\S+),/.exec(prompt)?.[1] ?? thread.member;
    if (params.model) thread.thread.model = params.model;
    if (params.effort) thread.thread.reasoningEffort = params.effort;
    const turn = { id: `turn-${native.calls.length}`, status: 'completed' };
    thread.turns.push(turn);
    const block = reply(thread.member, prompt);
    thread.items.push({ id: `user-${turn.id}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
      { id: `agent-${turn.id}`, type: 'agentMessage', text: 'Notes.\n\n```gate-team\n' + JSON.stringify(block) + '\n```' });
    return { turn };
  };
  return threads;
}

test('a team turns one message into planned, reviewed and checked work in the group chat', async ({ page, gate }) => {
  let asked = false, returned = false;
  gate.native.models = catalog;
  let reviewStarted, completeReview;
  const reviewReady = new Promise((resolve) => { reviewStarted = resolve; });
  const threads = script(gate.native, (member, prompt) => {
    if (prompt.includes('Quick check') || prompt.includes('follow-up')) return { say: 'Noted.', actions: [{ type: 'finish' }] };
    if (prompt.includes('The acceptance check passed')) return { say: '', actions: [{ type: 'report', text: 'Export is ready.' }] };
    if (member === 'lead' && !asked) {
      asked = true;
      return { say: 'Which format?', actions: [{ type: 'ask_user', text: 'CSV or JSON?', options: ['CSV', 'JSON'] }] };
    }
    if (member === 'lead') return { say: 'Starting with CSV.', actions: [{ type: 'plan', title: 'Export', understanding: 'CSV only' }, { type: 'assign', key: 'export', to: 'repo', title: 'Write the export' }] };
    if (member === 'repo') return { say: 'Export written.', actions: [{ type: 'done', summary: 'Export written', evidence: ['npm test: 4 passed'], unverified: ['Windows'] }] };
    if (member === 'reviewer' && !returned) { returned = true; return { say: 'Quotes break it.', actions: [{ type: 'reject', reasons: ['Escape quotes'] }] }; }
    if (member === 'reviewer') return { hold: true, say: 'Good now.', actions: [{ type: 'approve', evidence: ['read the change'] }] };
    return { say: 'It exports.', actions: [{ type: 'approve', evidence: ['ran the export'], unverified: ['large files'] }] };
  });
  const baseRequest = gate.native.request;
  gate.native.request = (method, params) => {
    const result = baseRequest(method, params);
    if (method === 'turn/start') {
      const thread = threads.get(params?.threadId);
      const last = thread?.items.at(-1);
      if (thread?.member === 'reviewer' && last?.text.includes('"hold":true')) {
        const turn = thread.turns.at(-1);
        const replyItem = thread.items.pop();
        turn.status = 'inProgress';
        thread.thread.status = { type: 'active', activeFlags: [] };
        completeReview = () => {
          replyItem.text = replyItem.text.replace('"hold":true,', '');
          thread.items.push(replyItem);
          turn.status = 'completed';
          thread.thread.status = { type: 'idle' };
        };
        reviewStarted();
      }
    }
    return result;
  };
  await gate.open(page);
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await page.getByLabel('What does this team do?').fill('Maintain the repo');
  await page.getByRole('button', { name: 'Suggest members', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Member reviewer', exact: true })).toBeVisible();
  const lead = member(page.getByRole('main', { name: 'New team' }), 'lead');
  await selectMemberSetting(page, lead, 'Model', 'Studio');
  await selectMemberSetting(page, lead, 'Reasoning effort', 'low');
  await page.getByRole('button', { name: 'Create team', exact: true }).click();

  const input = page.getByRole('textbox', { name: 'Message the team' });
  await input.fill('Add an export');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByText('1 needs you')).toBeVisible();
  await log.getByRole('button', { name: 'CSV', exact: true }).click();

  // Interleave another task while reviewer is running so the approve message displays its #1 task tag.
  await reviewReady;
  await expect(log.getByRole('list', { name: 'Working now' })).toContainText('reviewer is reviewing Write the export');
  const teamId = page.url().split('#team/')[1];
  const headers = { Origin: gate.origin };
  expect((await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: 'Quick check 1' } })).status()).toBe(201);
  await expect.poll(async () => {
    const { tasks } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
    return tasks.filter(({ phase }) => phase === 'done').length;
  }).toBe(1);
  completeReview();

  await expect(log.getByText('Export is ready.', { exact: true })).toBeVisible();
  await expect(log.getByText('Answered: CSV', { exact: true })).toBeVisible();
  await expect(log.getByText('Returned, round 1', { exact: true })).toBeVisible();
  await expect(log.getByText('Escape quotes', { exact: true })).toBeVisible();
  await expect(log.getByText('Final check passed', { exact: true })).toBeVisible();
  const plan = log.locator('[data-kind="plan"]').filter({ hasText: 'Starting with CSV.' });
  await expect(plan.getByText('Done', { exact: true })).toBeVisible();
  await expect(plan.getByText('returned 1×')).toBeVisible();
  await expect(log.locator('[data-kind="report"]').getByText('Result', { exact: true })).toBeVisible();
  await expect(log.locator('[data-kind="report"]').getByText('large files', { exact: true })).toBeVisible();
  // The original conversation stays untouched, and each role works in its own session.
  expect(gate.native.writes.filter(({ params }) => params.threadId === 'native')).toEqual([]);
  expect([...threads.values()].map(({ member }) => member)).toEqual(['lead', 'repo', 'reviewer', 'tester']);
  expect(gate.native.calls.find(({ method }) => method === 'turn/start')?.params)
    .toMatchObject({ threadId: 'member-1', model: 'codex-model', effort: 'low' });

  await log.locator('[data-kind="done"]').first().getByRole('button', { name: 'Open session' }).click();
  await expect(page).toHaveURL(/#session\/.+\/member-2$/);
  await page.goBack();
  await expect(log.getByText('Export is ready.', { exact: true })).toBeVisible();

  // At 390px, an approve header with recipient, badge, #number, time, and session link stays on one line,
  // consecutive user messages omit empty headers, and Finished lists all completed tasks beyond 6.
  for (let n = 1; n < 6; n++) {
    const res = await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: `Quick check ${n + 1}` } });
    expect(res.status()).toBe(201);
  }
  await expect.poll(async () => {
    const { tasks } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
    return tasks.filter(({ phase }) => phase === 'done').length;
  }).toBe(7);
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  const approveHeader = log.locator('[data-kind="approve"]').first().locator('header');
  await expect(approveHeader.getByRole('button', { name: '#1', exact: true })).toBeVisible();
  const headerMetrics = await approveHeader.evaluate((header) => {
    const height = header.getBoundingClientRect().height;
    const items = [...header.querySelectorAll(':scope > div > *, :scope > button')].map((el) => el.getBoundingClientRect());
    const minTop = Math.min(...items.map((r) => r.top));
    const maxBottom = Math.max(...items.map((r) => r.bottom));
    return { height, span: maxBottom - minTop };
  });
  expect(headerMetrics.height).toBeLessThanOrEqual(24);
  expect(headerMetrics.span).toBeLessThanOrEqual(24);

  // Task menu lists all finished tasks (not truncated to 6).
  await page.getByRole('button', { name: 'Filter by task', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^#\d+ / })).toHaveCount(7);
  await page.getByRole('menuitem', { name: /#1 / }).click();

  // Consecutive user messages in the same task within 5 minutes do not leave an empty header container.
  await page.getByRole('button', { name: 'Pause team', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resume team', exact: true })).toBeVisible();
  await input.fill('First follow-up');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  await expect(log.getByText('First follow-up', { exact: true })).toBeVisible();
  await input.fill('Second follow-up');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  const secondUser = log.locator('article[data-kind="message"]').filter({ hasText: 'Second follow-up' });
  await expect(secondUser).toBeVisible();
  expect(await secondUser.locator('div.mb-1').count()).toBe(0);
});

test('team drafts survive navigation and a mention addresses one member', async ({ page, gate }) => {
  const threads = script(gate.native, (member) => ({ say: `${member} here.`, actions: member === 'lead' ? [{ type: 'finish' }] : [] }));
  await gate.open(page);
  const { id } = await (await page.request.post(gate.origin + '/api/teams', { headers: { Origin: gate.origin }, data: { name: 'Core', goal: 'Maintain', members: ['lead', 'developer'].map(role =>
    ({ handle: role, role, duty: '', serverId: gate.serverUrl.split('/').at(-1), cwd: '/repo' })) } })).json();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Core' }).click();
  await expect(page).toHaveURL(new RegExp(`#team/${id}$`));
  const input = page.getByRole('textbox', { name: 'Message the team' });
  await input.fill('@dev');
  const menu = page.getByRole('listbox', { name: 'Mention a member' });
  await expect(menu.getByRole('option')).toHaveCount(1);
  // Enter completes the name instead of sending half of it.
  await input.press('Enter');
  await expect(input).toHaveValue('@developer ');
  await expect(menu).toHaveCount(0);
  await input.press('Enter');
  await expect(input).toHaveValue('@developer ');
  await input.pressSequentially('status?');
  await page.goBack();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await page.goForward();
  await expect(input).toHaveValue('@developer status?');
  await page.getByRole('button', { name: 'Send to developer', exact: true }).click();
  await expect(page.getByRole('log').getByText('developer here.', { exact: true })).toBeVisible();
  expect([...threads.values()][0].member).toBe('developer');
  await input.fill('@');
  await expect(menu.getByRole('option')).toHaveText([/lead/, /developer/, /all/]);
  await input.press('ArrowUp');
  await input.press('Tab');
  await expect(input).toHaveValue('@all ');
  await input.fill('@');
  await input.press('Escape');
  await expect(menu).toHaveCount(0);
  await input.fill('Hi');
  await page.getByRole('log').getByRole('button', { name: 'Write to developer' }).first().click();
  await expect(input).toHaveValue('@developer Hi');
  await expect(input).toBeFocused();
  await page.keyboard.type(' there');
  await expect(input).toHaveValue('@developer Hi there');
  await input.fill('@developer Hi');
  await page.getByRole('button', { name: /^lead, Lead/ }).click();
  await page.getByRole('button', { name: 'Mention', exact: true }).click();
  await expect(input).toHaveValue('@developer @lead Hi');
  await expect(input).toBeFocused();
  await input.fill('@lead@developer大家好');
  await expect(page.getByRole('button', { name: 'Send to lead, developer', exact: true })).toBeVisible();
  await input.fill('@所有人介绍下自己');
  await page.getByRole('button', { name: 'Send to lead, developer', exact: true }).click();
  await expect(page.getByRole('log').getByText('lead here.', { exact: true })).toBeVisible();
  await expect(page.getByRole('log').getByText('developer here.', { exact: true })).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(input).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

async function openTeamSettings(page, name) {
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name, exact: true }).click();
  await page.getByRole('button', { name: 'Team settings', exact: true }).click();
  return page.getByRole('form', { name: 'Team settings' });
}

async function saveTeamSettings(page, form, url) {
  const pending = page.waitForResponse(response => response.url() === url && response.request().method() === 'PUT');
  await form.getByRole('button', { name: 'Save team' }).click();
  const response = await pending;
  expect(response.ok()).toBe(true);
  await expect(form).toHaveCount(0);
  return response.request().postDataJSON();
}

const member = (form, name) => form.getByRole('group', { name: `Member ${name}`, exact: true });
const selectMemberSetting = async (page, row, field, label) => {
  await row.getByRole('combobox', { name: field, exact: true }).click();
  await page.getByRole('option', { name: label, exact: true }).click();
};
function deferRead() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const catalog = [
  { model: 'codex-model', displayName: 'Studio', supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) },
  { model: 'quick', displayName: 'Quick', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  { model: 'analysis', displayName: 'Analysis', supportedReasoningEfforts: ['low', 'high'].map(reasoningEffort => ({ reasoningEffort })) },
];
const claudeTest = test.extend({ withClaude: true });

test('team member models use the shared catalog and apply on the next turn', async ({ page, gate }) => {
  gate.native.models = catalog;
  const nativeThread = gate.native.thread;
  Object.assign(nativeThread, { model: 'codex-model', reasoningEffort: 'medium' });
  const threads = script(gate.native, () => ({ say: 'Developer replied.' }));
  threads.set(nativeThread.id, { thread: nativeThread, turns: [], items: [{ id: 'previous', type: 'agentMessage', text: 'Existing history' }] });
  const originalTool = gate.serverUrl.split('/').at(-1);
  const modelRequests = [];
  page.on('request', (request) => {
    if (request.url() === gate.serverUrl + '/models') modelRequests.push(request.url());
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const { id } = await (await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Team models', goal: 'Check model preferences',
    members: ['lead', 'developer', 'reviewer'].map(role => ({ handle: role, role, duty: '', serverId: originalTool, cwd: '/repo',
      ...(role === 'lead' ? { model: 'retired-model', effort: 'previous-effort' } : {}),
    })),
  } })).json();
  const url = gate.origin + '/api/teams/' + id;
  const { members } = await (await page.request.get(url)).json();
  const developer = members.find(({ handle }) => handle === 'developer');
  const adopted = await page.request.put(url + '/members/' + developer.id + '/session', { headers, data: { sessionId: nativeThread.id } });
  expect(adopted.status()).toBe(204);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Team models', exact: true }).click();
  const turns = () => gate.native.calls.filter(({ method, params }) => method === 'turn/start' && params.threadId === nativeThread.id);
  const send = async (text, count) => {
    const response = await page.request.post(url + '/messages', { headers, data: { text, memberIds: [developer.id] } });
    expect(response.status()).toBe(201);
    await expect(page.getByRole('log').getByText('Developer replied.', { exact: true })).toHaveCount(count);
    expect(turns()).toHaveLength(count);
  };
  await send('First check', 1);
  gate.native.modelError = 'Catalog temporarily unavailable.';
  await page.getByRole('button', { name: /^developer, Developer/ }).click();
  const popover = page.getByRole('dialog', { name: 'developer' });
  await expect(popover.getByText('codex-model', { exact: true })).toBeVisible();
  await expect(popover.getByText('medium', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  const form = await openTeamSettings(page, 'Team models');
  await expect(form.getByText(/Catalog temporarily unavailable/)).toHaveCount(1);
  await expect(form.getByRole('button', { name: 'Save team' })).toBeEnabled();
  gate.native.modelError = undefined;
  await form.getByRole('button', { name: 'Retry loading models' }).click();
  const row = member(form, 'developer');
  await expect(row.getByText('Current model: Studio', { exact: true })).toBeVisible();
  await expect(row.getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
  await expect(member(form, 'lead').getByRole('combobox', { name: 'Model', exact: true })).toHaveText('retired-model');
  await expect(member(form, 'lead').getByRole('combobox', { name: 'Reasoning effort', exact: true })).toHaveText('previous-effort');
  await expect(member(form, 'lead').getByText('Uses the configured settings on the first turn')).toBeVisible();
  await selectMemberSetting(page, row, 'Reasoning effort', 'high');
  await selectMemberSetting(page, row, 'Model', 'Quick');
  await expect(row.getByRole('combobox', { name: 'Reasoning effort', exact: true })).toHaveText('Keep current');
  await selectMemberSetting(page, row, 'Reasoning effort', 'low');
  const update = await saveTeamSettings(page, form, url);
  expect(update.members.find(({ handle }) => handle === 'developer')).toMatchObject({ model: 'quick', effort: 'low' });
  expect(update.members.find(({ handle }) => handle === 'lead')).toMatchObject({ model: 'retired-model', effort: 'previous-effort' });
  expect(turns()).toHaveLength(1);
  await send('Second check', 2);
  expect(turns()[1].params).toMatchObject({ model: 'quick', effort: 'low' });

  const clear = await openTeamSettings(page, 'Team models');
  const saved = member(clear, 'developer');
  await selectMemberSetting(page, saved, 'Model', 'Keep current');
  await selectMemberSetting(page, saved, 'Reasoning effort', 'Keep current');
  await saveTeamSettings(page, clear, url);
  await send('Third check', 3);
  expect(turns()[2].params).not.toHaveProperty('model');
  expect(turns()[2].params).not.toHaveProperty('effort');
  expect(nativeThread).toMatchObject({ model: 'quick', reasoningEffort: 'low' });
  expect(modelRequests).toHaveLength(2);
});

claudeTest('team settings share a session-scoped model catalog', async ({ page, gate }) => {
  const serverId = gate.claudeId;
  const { sessions, models, modelRequests } = gate.secondary;
  for (const id of ['dev-session', 'review-session']) {
    sessions.set(id, { id, name: id, cwd: '/repo', state: 'idle', updatedAt: 1700000000000 });
    models.set(id, [{ id: 'scoped', name: 'Session model', efforts: [{ id: 'high', description: 'High' }] }]);
  }
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Session models', goal: 'Configure the session tools',
    members: ['lead', 'developer', 'reviewer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const url = gate.origin + '/api/teams/' + (await created.json()).id;
  const { members } = await (await page.request.get(url)).json();

  const modelUrl = gate.origin + '/api/servers/' + serverId + '/models';
  const initial = page.waitForResponse(response => response.url() === modelUrl);
  const form = await openTeamSettings(page, 'Session models');
  expect(await (await initial).json()).toEqual({ models: [] });
  const model = { name: 'Model', exact: true };
  const effort = { name: 'Reasoning effort', exact: true };
  await expect(form.getByRole('combobox', model)).toHaveCount(0);
  expect(modelRequests).toEqual([undefined]);

  for (const [handle, sessionId] of [['developer', 'dev-session'], ['reviewer', 'review-session']]) {
    const { id } = members.find(entry => entry.handle === handle);
    const adopted = await page.request.put(url + '/members/' + id + '/session', { headers, data: { sessionId } });
    expect(adopted.status()).toBe(204);
    await expect(member(form, handle).getByRole('combobox', model)).toHaveText('Keep current');
  }
  const lead = member(form, 'lead');
  await expect(lead.getByRole('combobox', model)).toHaveCount(0);
  await expect(lead.getByRole('combobox', effort)).toHaveCount(0);
  const reviewer = member(form, 'reviewer');
  await selectMemberSetting(page, reviewer, 'Model', 'Session model');
  await selectMemberSetting(page, reviewer, 'Reasoning effort', 'high');
  const saved = await saveTeamSettings(page, form, url);
  expect(saved.members.find(({ handle }) => handle === 'reviewer')).toMatchObject({ model: 'scoped', effort: 'high' });

  const reopened = await openTeamSettings(page, 'Session models');
  await expect(member(reopened, 'reviewer').getByRole('combobox', model)).toHaveText('Session model');
  expect(modelRequests).toEqual([undefined, 'dev-session']);
});

claudeTest('team settings and member popovers refresh current session settings on open', async ({ page, gate }) => {
  const { sessions, models, detailReads, beforeDetail } = gate.secondary;
  const secondary = gate.claudeId;
  const codex = gate.serverUrl.split('/').at(-1);
  Object.assign(gate.native.thread, { model: 'codex-model', reasoningEffort: 'medium' });
  gate.native.models = catalog;
  sessions.set('developer', { id: 'developer', name: 'Developer', cwd: '/repo', state: 'idle', updatedAt: 1700000000000, model: 'opus' });
  sessions.set('reviewer', { ...sessions.get('developer'), id: 'reviewer', name: 'Reviewer' });
  models.set('developer', [{ id: 'opus', name: 'Opus 5.6', efforts: [] }]);
  await page.clock.install();
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Current settings', goal: 'Check native settings',
    members: ['lead', 'developer', 'reviewer', 'tester'].map(role => ({ handle: role, role, duty: '', serverId: role === 'lead' ? codex : secondary, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const url = gate.origin + '/api/teams/' + (await created.json()).id;
  const { members } = await (await page.request.get(url)).json();
  for (const [handle, sessionId] of [['lead', gate.native.thread.id], ['developer', 'developer'], ['reviewer', 'reviewer']]) {
    const { id } = members.find(entry => entry.handle === handle);
    expect((await page.request.put(url + '/members/' + id + '/session', { headers, data: { sessionId } })).status()).toBe(204);
  }
  detailReads.length = 0;
  const { servers } = await (await page.request.get(gate.origin + '/api/monitor')).json();
  for (const id of [codex, secondary]) {
    const snapshot = servers.find(server => server.id === id).sessions;
    expect(snapshot.length).toBeGreaterThan(0);
    expect(snapshot.every(({ model, effort }) => model === undefined && effort === undefined)).toBe(true);
  }

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Current settings', exact: true }).click();
  const openDeveloper = () => page.getByRole('button', { name: /^developer, Developer/ }).click();
  const popover = page.getByRole('dialog', { name: 'developer' });
  await openDeveloper();
  await expect(popover.getByText('Current model: Opus 5.6', { exact: true })).toBeVisible();
  await expect(popover.getByText('Reasoning effort: not reported by the tool', { exact: true })).toBeVisible();
  expect(detailReads).toEqual(['developer']);
  await page.keyboard.press('Escape');

  const developerRead = deferRead();
  const reviewerRead = deferRead();
  beforeDetail.set('developer', () => developerRead.promise);
  beforeDetail.set('reviewer', async () => {
    await reviewerRead.promise;
    throw new Error('Reviewer tool is offline.');
  });
  sessions.set('developer', { ...sessions.get('developer'), model: 'session-only-model', effort: 'low' });
  try {
    const form = await openTeamSettings(page, 'Current settings');
    const developer = member(form, 'developer');
    const reviewer = member(form, 'reviewer');
    await expect(developer.getByText('Current model: Opus 5.6', { exact: true })).toBeVisible();
    await expect(reviewer.getByRole('status')).toHaveText('Loading session settings…');
    await expect(member(form, 'tester').getByText("Starts with the tool's own settings", { exact: true })).toBeVisible();
    await expect(member(form, 'lead').getByText('Current model: Studio', { exact: true })).toBeVisible();
    await expect(member(form, 'lead').getByText('Reasoning effort: medium', { exact: true })).toBeVisible();

    developerRead.resolve();
    await expect(developer.getByText('Current model: session-only-model', { exact: true })).toBeVisible();
    await expect(developer.getByText('Reasoning effort: low', { exact: true })).toBeVisible();
    await expect(reviewer.getByRole('status')).toHaveText('Loading session settings…');
    reviewerRead.resolve();
    await expect(reviewer.getByText('Could not load session settings. Reviewer tool is offline.')).toBeVisible();

    expect(detailReads.filter(id => id === 'developer')).toHaveLength(2);
    expect(detailReads.filter(id => id === 'reviewer')).toHaveLength(1);
    const teamRead = page.waitForResponse(response => response.url() === url && response.request().method() === 'GET');
    await page.clock.fastForward(31_000);
    await teamRead;
    expect(detailReads).toHaveLength(3);
    await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Keep other changes');
    expect(await saveTeamSettings(page, form, url)).toEqual({ goal: 'Keep other changes' });
  } finally {
    developerRead.resolve();
    reviewerRead.resolve();
  }

  const pendingRead = deferRead();
  beforeDetail.set('developer', () => pendingRead.promise);
  const detailUrl = gate.origin + '/api/servers/' + secondary + '/sessions/developer';
  try {
    await openDeveloper();
    await expect(popover.getByText('Current model: session-only-model', { exact: true })).toBeVisible();
    await expect(popover.getByRole('status')).toHaveText('Loading session settings…');
    await expect.poll(() => detailReads.filter(id => id === 'developer').length).toBe(3);
    const cancelled = page.waitForEvent('requestfailed', request => request.url() === detailUrl);
    await page.keyboard.press('Escape');
    await cancelled;
  } finally {
    beforeDetail.delete('developer');
    pendingRead.resolve();
  }

  sessions.set('developer', { ...sessions.get('developer'), model: 'opus', effort: 'high' });
  await openDeveloper();
  await expect(popover.getByText('Current model: Opus 5.6', { exact: true })).toBeVisible();
  await expect(popover.getByText('Reasoning effort: high', { exact: true })).toBeVisible();
  expect(detailReads.filter(id => id === 'developer')).toHaveLength(4);
});

test('saving team settings preserves concurrent changes from another browser', async ({ page, other, gate }) => {
  await Promise.all([gate.open(page), gate.open(other)]);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Concurrent settings', goal: 'Original goal',
    members: ['lead', 'developer', 'reviewer', 'tester'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const first = await openTeamSettings(page, 'Concurrent settings');
  const second = await openTeamSettings(other, 'Concurrent settings');
  await first.getByRole('textbox', { name: 'Goal', exact: true }).fill('First browser goal');
  await member(first, 'developer').getByLabel('Duty', { exact: true }).fill('First browser duty');
  await first.getByRole('button', { name: 'Remove tester' }).click();

  await second.getByLabel('Team name', { exact: true }).fill('Renamed elsewhere');
  await second.getByRole('textbox', { name: 'Goal', exact: true }).fill('Second browser goal');
  await second.getByRole('textbox', { name: 'Handbook', exact: true }).fill('Second browser handbook');
  await member(second, 'developer').getByLabel('Duty', { exact: true }).fill('Second browser duty');
  await member(second, 'developer').getByLabel('Working directory').fill('/repo/updated');
  await member(second, 'reviewer').getByLabel('Duty', { exact: true }).fill('Changed elsewhere');
  await second.getByRole('button', { name: 'Add member' }).click();
  await member(second, 'member-5').getByLabel('Name', { exact: true }).fill('newcomer');
  await saveTeamSettings(other, second, url);
  await saveTeamSettings(page, first, url);

  const saved = await (await page.request.get(url)).json();
  expect(saved.members.filter(({ removed }) => !removed).map(({ handle }) => handle)).toEqual(['lead', 'developer', 'reviewer', 'newcomer']);
  expect(saved.team).toMatchObject({ name: 'Renamed elsewhere', goal: 'First browser goal', handbook: 'Second browser handbook' });
  expect(saved.members.find(({ handle }) => handle === 'developer')).toMatchObject({ duty: 'First browser duty', cwd: '/repo/updated' });
  expect(saved.members.find(({ handle }) => handle === 'reviewer')?.duty).toBe('Changed elsewhere');
  expect(saved.members.find(({ handle }) => handle === 'tester')?.removed).toBe(true);

  const rename = await openTeamSettings(page, 'Renamed elsewhere');
  await rename.getByLabel('Team name', { exact: true }).fill('Final name');
  expect(await saveTeamSettings(page, rename, url)).toEqual({ name: 'Final name' });
});

claudeTest('team settings keep a tool and its model configuration together', async ({ page, gate }) => {
  gate.native.models = catalog;
  const originalTool = gate.serverUrl.split('/').at(-1);
  const otherTool = gate.claudeId;
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const originalConfig = { serverId: originalTool, cwd: '/repo', model: 'codex-model', effort: 'high' };
  const otherConfig = { serverId: otherTool, cwd: '/other', model: 'claude-model', effort: 'low' };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Tool settings', goal: 'Set a tool', members: [
      { handle: 'lead', role: 'lead', duty: '', serverId: originalTool, cwd: '/repo' },
      { handle: 'developer', role: 'developer', duty: '', ...originalConfig },
    ],
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const roster = async () => (await (await page.request.get(url)).json()).members.filter(({ removed }) => !removed);
  const developer = async () => (await roster()).find(({ handle }) => handle === 'developer');
  const waitForConfiguration = (configuration) => page.waitForResponse(async (response) => {
    if (response.url() !== url || response.request().method() !== 'GET' || !response.ok()) return false;
    const current = (await response.json()).members.find(({ handle }) => handle === 'developer');
    return current && Object.entries(configuration).every(([field, value]) => current[field] === value);
  });
  const setConfiguration = async (configuration) => {
    const members = (await roster()).map(entry => entry.handle === 'developer' ? { ...entry, ...configuration } : entry);
    const refreshed = waitForConfiguration(configuration);
    expect((await page.request.put(url, { headers, data: { members } })).ok()).toBe(true);
    await refreshed;
  };
  const changeTool = async (form, label) => {
    await member(form, 'developer').getByRole('combobox', { name: 'Tool and server' }).click();
    await page.getByRole('option', { name: label, exact: true }).click();
  };

  expect(await developer()).toMatchObject(originalConfig);
  const form = await openTeamSettings(page, 'Tool settings');
  await changeTool(form, 'Claude Code · Development');
  await saveTeamSettings(page, form, url);
  const switched = await developer();
  expect(switched.serverId).toBe(otherTool);
  expect(switched.model).toBeUndefined();
  expect(switched.effort).toBeUndefined();

  await setConfiguration(originalConfig);
  const directory = await openTeamSettings(page, 'Tool settings');
  await member(directory, 'developer').getByLabel('Working directory').fill('/my-repo');
  await setConfiguration(otherConfig);
  const refreshed = waitForConfiguration({ ...originalConfig, cwd: '/my-repo' });
  await saveTeamSettings(page, directory, url);
  await refreshed;
  expect(await developer()).toMatchObject({ ...originalConfig, cwd: '/my-repo' });

  for (const [field, label, configuration] of [
    ['Model', 'Analysis', { ...originalConfig, model: 'analysis', cwd: '/my-repo' }],
    ['Reasoning effort', 'low', { ...originalConfig, model: 'analysis', effort: 'low', cwd: '/my-repo' }],
  ]) {
    const edit = await openTeamSettings(page, 'Tool settings');
    await selectMemberSetting(page, member(edit, 'developer'), field, label);
    await setConfiguration(otherConfig);
    const applied = waitForConfiguration(configuration);
    await saveTeamSettings(page, edit, url);
    await applied;
    expect(await developer()).toMatchObject(configuration);
  }

  const reverted = await openTeamSettings(page, 'Tool settings');
  await changeTool(reverted, 'Claude Code · Development');
  await changeTool(reverted, 'Codex · Development');
  await setConfiguration(otherConfig);
  await reverted.getByRole('textbox', { name: 'Goal', exact: true }).fill('New goal');
  expect(await saveTeamSettings(page, reverted, url)).toEqual({ goal: 'New goal' });
  expect(await developer()).toMatchObject(otherConfig);
});

test('saving restores an edited member removed in another browser', async ({ page, other, gate }) => {
  await Promise.all([gate.open(page), gate.open(other)]);
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers: { Origin: gate.origin }, data: {
    name: 'Removing members', goal: 'Edit the roster',
    members: ['lead', 'developer', 'reviewer', 'tester'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const before = (await (await page.request.get(url)).json()).members.find(({ handle }) => handle === 'developer');
  const edit = await openTeamSettings(page, 'Removing members');
  await member(edit, 'developer').getByLabel('Duty', { exact: true }).fill('Keep this edit');
  const remove = await openTeamSettings(other, 'Removing members');
  await remove.getByRole('button', { name: 'Remove developer', exact: true }).click();
  await remove.getByRole('button', { name: 'Remove reviewer', exact: true }).click();
  await saveTeamSettings(other, remove, url);
  const submitted = await saveTeamSettings(page, edit, url);
  const { members } = await (await page.request.get(url)).json();
  const restored = members.find(({ removed, handle }) => !removed && handle === 'developer');
  expect(restored).toMatchObject({ duty: 'Keep this edit' });
  expect(restored.id).not.toBe(before.id);
  expect(submitted.members.find(({ handle }) => handle === 'developer')).not.toHaveProperty('id');
  expect(submitted.members.some(({ handle }) => handle === 'reviewer')).toBe(false);
  expect(members.find(({ id }) => id === before.id).removed).toBe(true);
  expect(members.find(({ handle }) => handle === 'reviewer').removed).toBe(true);
});

test('@all and mention suggestions use only members available to the current task', async ({ page, gate }) => {
  let hired = 0;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('This is a new request.')) {
      const name = hired++ === 0 ? 'tester' : 'tester-2';
      return { say: `Working with @${name}.`, actions: [{ type: 'hire', role: 'tester', duty: 'Help with this task' }, { type: 'finish' }] };
    }
    return { say: `Reply from ${member}.`, actions: member === 'lead' ? [{ type: 'finish' }] : [] };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Temporary helpers', goal: 'Use task-scoped members',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Temporary helpers' }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  for (const [request, helper] of [['First scoped request', 'tester'], ['Second scoped request', 'tester-2']]) {
    const seeded = await page.request.post(url + '/messages', { headers, data: { text: request } });
    expect(seeded.status()).toBe(201);
    await expect(log.locator(`button[data-mention="${helper}"]`).first()).toBeVisible();
  }
  const { members, tasks } = await (await page.request.get(url)).json();
  const ids = (...handles) => handles.map(handle => members.find(member => member.handle === handle).id);
  const [firstTask, secondTask] = tasks;
  expect(members.find(({ handle }) => handle === 'tester').taskId).toBe(firstTask.id);
  expect(members.find(({ handle }) => handle === 'tester-2').taskId).toBe(secondTask.id);

  const input = page.getByRole('textbox', { name: 'Message the team' });
  const submit = async (text, members, taskId) => {
    await input.fill('@all ' + text);
    const pending = page.waitForResponse(response => response.url() === url + '/messages' && response.request().method() === 'POST');
    await page.getByRole('button', { name: /^Send to / }).click();
    const response = await pending;
    expect(response.status(), await response.text()).toBe(201);
    const sent = response.request().postDataJSON();
    expect(sent.memberIds).toEqual(members);
    expect(sent.taskId).toBe(taskId);
    await expect(input).toHaveValue('');
  };
  const suggestions = () => page.getByRole('listbox', { name: 'Mention a member' }).getByRole('option');
  await submit('New request for everyone', ids('lead', 'developer'));
  await input.fill('@');
  await expect(suggestions()).toHaveText([/lead/, /developer/, /all/]);
  await expect(log.locator('button[data-mention="tester-2"]').first()).toBeVisible();

  await page.getByRole('button', { name: 'Filter by task', exact: true }).click();
  await page.getByRole('menuitem', { name: /#1 First scoped request/ }).click();
  await input.clear();
  await input.fill('@');
  await expect(suggestions()).toHaveText([/lead/, /developer/, /tester/, /all/]);
  await expect(page.getByRole('option', { name: 'tester-2', exact: true })).toHaveCount(0);
  await submit('Follow-up for everyone', ids('lead', 'developer', 'tester'), firstTask.id);
  await expect(log.getByText('Reply from tester.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Filter by task', exact: true }).click();
  await page.getByRole('menuitem', { name: /#2 Second scoped request/ }).click();
  await input.fill('@');
  await expect(page.getByRole('option', { name: 'tester-2', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'tester', exact: true })).toHaveCount(0);
});

test('a team finds a reused session’s prompt on an older native history page', async ({ page, gate }) => {
  const threads = script(gate.native, (_member, prompt) => ({
    say: prompt.includes('Second request') ? 'Second answer' : 'First answer',
  }));
  const request = gate.native.request.bind(gate.native);
  const cursor = 'before + / reply';
  gate.native.request = (method, params) => {
    const result = request(method, params);
    const thread = threads.get(params?.threadId);
    if (method !== 'thread/items/list' || thread?.turns.length !== 2) return result;
    if (params.cursor === cursor) return { data: result.data.slice(1), nextCursor: null };
    const laterUser = { id: 'later-user', type: 'userMessage', content: [{ type: 'text', text: 'Native follow-up' }] };
    return { data: [{ item: laterUser }, result.data[0]], nextCursor: cursor };
  };
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const response = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'History', goal: 'Answer questions',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })) } });
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'History' }).click();
  const input = page.getByRole('textbox', { name: 'Message the team' });
  const log = page.getByRole('log', { name: 'Group messages' });
  for (const [text, answer] of [['First request', 'First answer'], ['Second request', 'Second answer']]) {
    await input.fill('@developer ' + text);
    await page.getByRole('button', { name: 'Send to developer', exact: true }).click();
    await expect(log.getByText(answer, { exact: true })).toBeVisible();
  }
  await expect(log.getByText('First answer', { exact: true })).toHaveCount(1);
  const [threadId] = threads.keys();
  expect([...threads.keys()]).toHaveLength(1);
  expect(gate.native.calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: 'thread/items/list', params: expect.objectContaining({ threadId, cursor }) }),
  ]));
});

test('session creation exposes the native acknowledgement for an exact interrupt', async ({ page, gate }) => {
  const threads = script(gate.native, () => ({ say: 'Checking.' }));
  const request = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    const thread = threads.get(params?.threadId);
    if (method === 'turn/interrupt' && thread) {
      gate.native.calls.push({ method, params });
      const turn = thread.turns.find(({ id }) => id === params.turnId);
      if (!turn || turn.status !== 'inProgress') throw new Error('No matching active turn');
      turn.status = 'interrupted';
      return {};
    }
    const result = request(method, params);
    if (method === 'turn/start' && thread) result.turn.status = 'inProgress';
    return result;
  };
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const prompt = '[team message test] Team "History", final check';
  const created = await page.request.post(gate.serverUrl + '/sessions', { headers, data: { cwd: '/repo', prompt } });
  expect(created.status()).toBe(201);
  const { session, turnId } = await created.json();
  const nativeTurn = threads.get(session.id).turns[0];
  expect(turnId).toBe(nativeTurn.id);
  const stopped = await page.request.post(gate.serverUrl + '/sessions/' + session.id + '/interrupt', { headers, data: { turnId } });
  expect(stopped.ok()).toBe(true);
  expect(gate.native.writes.slice(-2)).toEqual([
    { method: 'turn/start', params: { threadId: session.id, input: [{ type: 'text', text: prompt }] } },
    { method: 'turn/interrupt', params: { threadId: session.id, turnId } },
  ]);
  expect(nativeTurn.status).toBe('interrupted');
});

test('two members edit separate worktrees before Gate integrates either assignment', async ({ page, gate }) => {
  const scratch = mkdtempSync(join(tmpdir(), 'gate-browser-team-'));
  const repo = join(scratch, 'repo');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'Gate Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'commit', '--allow-empty', '-m', 'Base');
    gate.native.gitScratch = scratch;
    const directories = new Map();
    const threads = script(gate.native, (member, prompt) => {
      if (prompt.includes('The acceptance check passed')) return { actions: [{ type: 'report', text: 'Both changes integrated.' }] };
      if (member === 'lead') return { actions: ['alice', 'bob'].map(to => ({ type: 'assign', to, key: to, title: to, review: false })) };
      if (member === 'tester') return { actions: [{ type: 'approve' }] };
      const directory = /^Directory for this task: (.+) \(Git worktree/m.exec(prompt)?.[1];
      directories.set(member, directory);
      return { actions: [{ type: 'done', summary: 'Committed.' }] };
    });
    const request = gate.native.request.bind(gate.native);
    gate.native.request = (method, params) => {
      const result = request(method, params);
      const member = threads.get(params?.threadId)?.member;
      if (method === 'turn/start' && directories.has(member)) result.turn.status = 'inProgress';
      return result;
    };
    await gate.open(page);
    const headers = { Origin: gate.origin };
    const serverId = gate.serverUrl.split('/').at(-1);
    const members = ['lead', 'alice', 'bob', 'tester'].map(handle => ({
      handle, role: ['alice', 'bob'].includes(handle) ? 'developer' : handle, duty: '', serverId, cwd: repo,
    }));
    const created = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'Parallel', goal: 'Edit in parallel', members } });
    expect(created.ok()).toBe(true);
    const { id } = await created.json();
    await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Parallel' }).click();
    await page.getByRole('textbox', { name: 'Message the team' }).fill('Make both edits');
    await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
    await expect.poll(() => directories.size).toBe(2);
    const active = [...threads.values()].filter(({ member }) => directories.has(member));
    expect(active.map(({ turns }) => turns[0].status)).toEqual(['inProgress', 'inProgress']);
    const avatars = page.getByRole('list', { name: 'Working now' }).locator('.team-avatar[data-active]');
    await expect(avatars).toHaveCount(2);
    const ringGaps = await avatars.evaluateAll((elements) => {
      const rings = elements.map((element) => {
        const avatar = element.getBoundingClientRect();
        const ring = getComputedStyle(element, '::after');
        return { top: avatar.top + parseFloat(ring.top), bottom: avatar.bottom - parseFloat(ring.bottom) };
      });
      return rings.slice(1).map((ring, index) => ring.top - rings[index].bottom);
    });
    expect(Math.min(...ringGaps)).toBeGreaterThanOrEqual(6);
    const { tasks } = await (await page.request.get(gate.origin + '/api/teams/' + id)).json();
    const [workspace] = tasks[0].workspaces;
    expect(git(workspace.directory, 'ls-files')).toBe('');
    expect(new Set(directories.values()).size).toBe(2);
    for (const { member, turns } of active) {
      const directory = directories.get(member);
      writeFileSync(join(directory, member), member);
      git(directory, 'add', member);
      git(directory, 'commit', '-m', 'Add ' + member);
      turns[0].status = 'completed';
    }
    await expect(page.getByRole('log').getByText('Both changes integrated.', { exact: true })).toBeVisible();
    expect(git(workspace.directory, 'ls-files')).toBe('alice\nbob');
    expect(git(repo, 'ls-files')).toBe('');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('pasting an image into team chat delivers it to Codex RPC and survives page reload', async ({ page, gate }) => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  script(gate.native, () => ({ say: 'I see the image.', actions: [{ type: 'finish' }] }));
  await gate.open(page);
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers: { Origin: gate.origin },
    data: {
      name: 'Visual', goal: 'Review screenshots',
      members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
    },
  });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Visual' }).click();
  await expect(page).toHaveURL(new RegExp(`#team/${id}$`));

  const input = page.getByRole('textbox', { name: 'Message the team' });
  await expect(page.getByRole('button', { name: 'Attach images', exact: true })).toBeVisible();
  await input.evaluate((target, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], 'bug.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
    target.dispatchEvent(event);
  }, [...pngBytes]);
  const staged = page.getByLabel('Attached images', { exact: true });
  await expect(staged.getByRole('img', { name: 'bug.png' })).toBeVisible();
  await input.fill('Check this screenshot');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();

  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.getByText('I see the image.', { exact: true })).toBeVisible();
  await expect(staged).toHaveCount(0);

  // Verify isolated Codex RPC received the pasted image alongside the prompt.
  const turnStart = gate.native.calls.find(({ method }) => method === 'turn/start');
  expect(turnStart).toBeTruthy();
  const imagePart = turnStart.params.input.find(({ type }) => type === 'image');
  expect(imagePart?.url).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
  const textPart = turnStart.params.input.find(({ type }) => type === 'text');
  expect(textPart?.text).toContain('Attached images (in order):');
  expect(textPart?.text).toContain('Check this screenshot');

  // Verify thumbnail renders, opens full-size preview, and still loads after reload.
  const thumb = log.getByRole('img', { name: 'Attached image 1' });
  await expect(thumb).toBeVisible();
  await expect.poll(() => thumb.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
  await log.getByRole('button', { name: 'Preview image 1' }).click();
  const dialog = page.getByRole('dialog', { name: 'Image 1' });
  await expect(dialog.getByRole('img', { name: 'Attached image 1, full size' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.reload();
  const reloadedThumb = page.getByRole('log', { name: 'Group messages' }).getByRole('img', { name: 'Attached image 1' });
  await expect(reloadedThumb).toBeVisible();
  await expect.poll(() => reloadedThumb.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
});
