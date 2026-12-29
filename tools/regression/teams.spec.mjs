import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { chooseTask, teamTool, settingsTab } from './team-tools.mjs';

// The members sit beside the chat or in a sheet above it. Opening one reads its current session settings.
async function openMember(page, handle) {
  const close = page.getByRole('button', { name: 'Close members', exact: true });
  if (!await close.count()) await page.getByRole('button', { name: /^Members/ }).click();
  await page.getByRole('button', { name: new RegExp(`^${handle}, `) }).click();
  return page.getByRole('group', { name: handle, exact: true });
}
const closeMembers = (page) => page.getByRole('button', { name: 'Close members', exact: true }).click();

// Rows that come into view are drawn completely right after a scroll. This measures once that is over.
async function steadyTop(row) {
  const top = () => row.evaluate((element) => element.isConnected ? element.getBoundingClientRect().top : NaN);
  await expect(row).not.toHaveAttribute('data-light');
  let last = NaN;
  await expect.poll(async () => { const before = last; last = await top(); return last === before; }, { intervals: [100] }).toBe(true);
  return last;
}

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
  let asked = false, returned = false, secondReview = false;
  gate.native.models = catalog;
  let reviewStarted, completeReview, secondReviewStarted, completeSecondReview;
  const reviewReady = new Promise((resolve) => { reviewStarted = resolve; });
  const secondReviewReady = new Promise((resolve) => { secondReviewStarted = resolve; });
  const threads = script(gate.native, (member, prompt) => {
    if (prompt.includes('The acceptance check passed')) return { say: '', actions: [{ type: 'report', text: 'Export is ready.' }] };
    if (member === 'lead' && prompt.includes('The user asked, in their own words:\n"""\nSecond export\n"""')) {
      return { say: 'Starting second export.', actions: [{ type: 'plan', title: 'Second export', understanding: 'Second export' }, { type: 'assign', key: 'export2', to: 'WorkerC', title: 'Write second export' }] };
    }
    if (member === 'lead' && (prompt.includes('Quick check') || prompt.includes('follow-up'))) return { say: 'Noted.', actions: [{ type: 'finish' }] };
    if (member === 'lead' && !asked) {
      asked = true;
      return { say: 'Which format?', actions: [{ type: 'ask_user', text: 'CSV or JSON?', options: ['CSV', 'JSON'] }] };
    }
    if (member === 'lead') return { say: 'Starting with CSV.', actions: [{ type: 'plan', title: 'Export', understanding: 'CSV only' }, { type: 'assign', key: 'export', to: 'repo', title: 'Write the export' }] };
    if (member === 'repo' || member === 'WorkerC') return { say: 'Export written.', actions: [{ type: 'done', summary: 'Export written', evidence: ['npm test: 4 passed'], unverified: ['Windows'] }] };
    if ((member === 'reviewer' || member === 'Reviewer') && prompt.includes('Write second export') && !secondReview) {
      secondReview = true;
      return { hold: 'second', say: 'Approved.', actions: [{ type: 'approve', evidence: ['checked'] }] };
    }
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
      if (last?.text.includes('"hold":true')) {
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
      } else if (last?.text.includes('"hold":"second"')) {
        const turn = thread.turns.at(-1);
        const replyItem = thread.items.pop();
        turn.status = 'inProgress';
        thread.thread.status = { type: 'active', activeFlags: [] };
        completeSecondReview = () => {
          replyItem.text = replyItem.text.replace('"hold":"second",', '');
          thread.items.push(replyItem);
          turn.status = 'completed';
          thread.thread.status = { type: 'idle' };
        };
        secondReviewStarted();
      }
    }
    return result;
  };
  await gate.open(page);
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await page.getByLabel('What does this team do?').fill('Maintain the repo');
  await page.getByRole('button', { name: 'Suggest a team', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Team members' })).toContainText('reviewer');
  const lead = await member(page.getByRole('main', { name: 'New team' }), 'lead');
  await selectMemberSetting(page, lead, 'Model', 'Studio');
  await selectMemberSetting(page, lead, 'Reasoning effort', 'low');
  await page.getByRole('button', { name: 'Create team', exact: true }).click();

  const input = page.getByRole('textbox', { name: 'Message the team' });
  await input.fill('Add an export');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByText('1 question')).toBeVisible();
  await page.getByRole('region', { name: 'Questions needing your answer' }).getByRole('button', { name: 'CSV', exact: true }).click();

  // Interleave another task while reviewer is running so the approve message displays its #1 task tag.
  await reviewReady;
  await expect(log.getByRole('list', { name: 'Working now' })).toContainText('reviewer is reviewing Write the export');
  // The real session has said nothing in this turn yet.
  await log.getByRole('list', { name: 'Working now' }).getByRole('button', { name: /^reviewer is reviewing/ }).click();
  const reviewing = page.getByRole('group', { name: 'Progress' });
  await expect(reviewing).toContainText('Write the export');
  await expect(reviewing).toContainText('Has not said anything yet');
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

  // Double-digit task number with realistic handles and a wide PM timestamp ("Reviewer to WorkerC Approved #10 11:33 PM") also fits on one line at 390px.
  const detailBefore = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
  const renamed = detailBefore.members.map((entry) => ({
    id: entry.id,
    handle: entry.handle === 'reviewer' ? 'Reviewer' : entry.handle === 'repo' ? 'WorkerC' : entry.handle,
    role: entry.role, duty: entry.duty, serverId: entry.serverId, cwd: entry.cwd,
  }));
  expect((await page.request.put(`${gate.origin}/api/teams/${teamId}`, { headers, data: { members: renamed } })).status()).toBe(200);
  for (let n = 6; n < 8; n++) {
    const res = await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: `Quick check ${n + 1}` } });
    expect(res.status()).toBe(201);
  }
  await expect.poll(async () => {
    const { tasks } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
    return tasks.filter(({ phase }) => phase === 'done').length;
  }).toBe(9);
  expect((await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: 'Second export' } })).status()).toBe(201);
  await secondReviewReady;
  expect((await page.request.post(`${gate.origin}/api/teams/${teamId}/messages`, { headers, data: { text: 'Quick check 9' } })).status()).toBe(201);
  await expect.poll(async () => {
    const { tasks } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
    return tasks.filter(({ phase }) => phase === 'done').length;
  }).toBe(10);
  completeSecondReview();
  await expect.poll(async () => {
    const { tasks } = await (await page.request.get(`${gate.origin}/api/teams/${teamId}`)).json();
    return tasks.filter(({ phase }) => phase === 'done').length;
  }).toBe(11);

  await page.reload();
  const wideApproveHeader = log.locator('[data-kind="approve"]').filter({ has: page.getByRole('button', { name: '#10', exact: true }) }).first().locator('header');
  await expect(wideApproveHeader.getByRole('button', { name: '#10', exact: true })).toBeVisible();
  await expect(wideApproveHeader).toContainText('Reviewer');
  await expect(wideApproveHeader).toContainText('WorkerC');
  const wideMetrics = await wideApproveHeader.evaluate((header) => {
    const measure = () => {
      const height = header.getBoundingClientRect().height;
      const items = [...header.querySelectorAll(':scope > div > *, :scope > button')].map((el) => el.getBoundingClientRect());
      const minTop = Math.min(...items.map((r) => r.top));
      const maxBottom = Math.max(...items.map((r) => r.bottom));
      return { height, span: maxBottom - minTop };
    };
    const live = measure();
    const timeEl = header.querySelector('time');
    const prev = timeEl?.textContent ?? null;
    if (timeEl) timeEl.textContent = '11:33 PM';
    const worst = measure();
    if (timeEl && prev !== null) timeEl.textContent = prev;
    return { live, worst };
  });
  expect(wideMetrics.live.height).toBeLessThanOrEqual(24);
  expect(wideMetrics.live.span).toBeLessThanOrEqual(24);
  expect(wideMetrics.worst.height).toBeLessThanOrEqual(24);
  expect(wideMetrics.worst.span).toBeLessThanOrEqual(24);

  // The list of tasks starts with the latest finished ones and reaches all of them.
  await teamTool(page, 'Tasks');
  const finishedTasks = page.locator('.team-panel [data-task]');
  await expect(finishedTasks).toHaveCount(8);
  await page.getByRole('button', { name: 'Show 3 more', exact: true }).click();
  await expect(finishedTasks).toHaveCount(11);
  await chooseTask(page, 1);

  // Consecutive user messages in the same task within 5 minutes do not leave an empty header container.
  await teamTool(page, 'Pause team');
  await expect(page.getByText('The team is paused.', { exact: false })).toBeVisible();
  await input.fill('First follow-up');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  await expect(log.getByText('First follow-up', { exact: true })).toBeVisible();
  await input.fill('Second follow-up');
  await page.getByRole('button', { name: 'Send to the team', exact: true }).click();
  const secondUser = log.locator('article[data-kind="message"]').filter({ hasText: 'Second follow-up' });
  await expect(secondUser).toBeVisible();
  expect(await secondUser.locator('div.mb-1').count()).toBe(0);
});

test('the team header and the chosen task keep their controls clear across narrow and resized widths', async ({ page, gate }) => {
  let planned = false;
  const heldWorkers = [];
  let finishAcceptance = null;
  const threads = script(gate.native, (member, prompt) => {
    if (prompt.includes('The acceptance check passed')) return { say: '', actions: [{ type: 'report', text: 'All done.' }] };
    if (member === 'lead' && !planned) {
      planned = true;
      return {
        say: 'Split across three workers.',
        actions: [
          { type: 'plan', title: 'Refactor team page narrow toolbar layout and prevent status overlap across sidebar widths', understanding: 'Check toolbar' },
          { type: 'assign', key: 'api', to: 'backend', title: 'API part', review: true, files: false },
          { type: 'assign', key: 'web', to: 'frontend', title: 'Web part', review: false, files: false },
          { type: 'assign', key: 'ui', to: 'designer', title: 'UI part', review: false, files: false },
        ],
      };
    }
    if (['backend', 'frontend', 'designer'].includes(member)) {
      return { hold: 'worker', say: `${member} done.`, actions: [{ type: 'done', summary: `${member} finished`, evidence: ['ok'] }] };
    }
    if (prompt.includes('The team says the task is finished')) {
      return { hold: 'accept', say: 'Checked.', actions: [{ type: 'approve', evidence: ['ok'] }] };
    }
    return { say: 'Looks good.', actions: [{ type: 'approve', evidence: ['ok'] }] };
  });
  const baseRequest = gate.native.request;
  gate.native.request = (method, params) => {
    const result = baseRequest(method, params);
    if (method === 'turn/start') {
      const thread = threads.get(params?.threadId);
      const last = thread?.items.at(-1);
      const holdMatch = last?.text.match(/"hold":"(worker|accept)",/);
      if (holdMatch) {
        const turn = thread.turns.at(-1);
        const replyItem = thread.items.pop();
        turn.status = 'inProgress';
        thread.thread.status = { type: 'active', activeFlags: [] };
        const release = () => {
          replyItem.text = replyItem.text.replace(holdMatch[0], '');
          thread.items.push(replyItem);
          turn.status = 'completed';
          thread.thread.status = { type: 'idle' };
        };
        if (holdMatch[1] === 'worker') heldWorkers.push(release);
        else finishAcceptance = release;
      }
    }
    return result;
  };
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Narrow bar', goal: 'Check responsive team toolbar',
    members: [
      { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
      { handle: 'backend', role: 'developer', duty: '', serverId, cwd: '/repo' },
      { handle: 'frontend', role: 'developer', duty: '', serverId, cwd: '/repo' },
      { handle: 'reviewer', role: 'reviewer', duty: '', serverId, cwd: '/repo' },
      { handle: 'tester', role: 'tester', duty: '', serverId, cwd: '/repo' },
      { handle: 'designer', role: 'developer', duty: '', serverId, cwd: '/repo' },
    ],
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Refactor team page narrow toolbar layout and prevent status overlap across sidebar widths' } })).status()).toBe(201);
  await expect.poll(() => heldWorkers.length).toBe(3);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Narrow bar/ }).click();
  await expect(page.getByRole('list', { name: 'Working now' }).locator('li')).toHaveCount(3);
  // The task that the chat is limited to stays through a reload of the page.
  const strip = page.getByRole('region', { name: 'Selected task' });
  const selectLongTask = async () => { if (!await strip.isVisible()) await chooseTask(page, 1); };
  await selectLongTask();

  const cases = [
    { width: 320, height: 640, sidebar: null },
    { width: 390, height: 844, sidebar: null },
    { width: 768, height: 700, sidebar: 320 },
    { width: 768, height: 700, sidebar: 520 },
    { width: 800, height: 700, sidebar: 320 },
    { width: 800, height: 700, sidebar: 520 },
    { width: 1024, height: 768, sidebar: 320 },
    { width: 1024, height: 768, sidebar: 520 },
    { width: 1440, height: 900, sidebar: 320 },
    { width: 1440, height: 900, sidebar: 520 },
  ];
  // Everything visible in a row from left to right, without overlaps and inside of it.
  const inRow = async (label, row, parts) => {
    const places = await row.evaluate((element, parts) => {
      const place = (node) => { const { left, right, width } = node.getBoundingClientRect(); return { left, right, width }; };
      return { row: place(element), overflow: document.documentElement.scrollWidth > innerWidth,
        parts: parts.map((part) => [...element.querySelectorAll(part)].filter((node) => node.getClientRects().length).map(place)[0]) };
    }, parts);
    expect(places.overflow, `${label}: page overflow`).toBe(false);
    places.parts.forEach((place, index) => {
      expect(place, `${label}: ${parts[index]} is there`).toBeTruthy();
      const before = places.parts[index - 1];
      expect(place.left, `${label}: ${parts[index]} does not overlap`).toBeGreaterThanOrEqual((before?.right ?? places.row.left) - 1);
      expect(place.right, `${label}: ${parts[index]} inside`).toBeLessThanOrEqual(places.row.right + 1);
    });
    return places;
  };
  const checkLayout = async (label, status) => {
    const header = page.locator('.gate-workspace .gate-header'), width = await header.evaluate((element) => element.clientWidth);
    const wide = width > 700, names = wide
      ? ['[aria-label^="Tasks"]', '[aria-label^="Members"]', '[aria-label="Handbook"]', '[aria-label="Simple mode"]', '[aria-label$=" team"]', '[aria-label="Team settings"]', '[aria-label="Search Gate"]']
      : ['[aria-label^="Tasks"]', '[aria-label^="Members"]', '[aria-label="More team actions"]'];
    const places = await inRow(label, header, ['.team-title', ...names]);
    expect(places.parts[0].width, `${label}: legible team name`).toBeGreaterThanOrEqual(50);
    await inRow(`${label}, task`, strip, ['.task-ring', '.task-strip-text', '[aria-label="Show steps"]', '[aria-label="Show all tasks"]']);
    expect(await strip.locator('.task-strip-text').evaluate((element) => element.clientWidth), `${label}: legible task`).toBeGreaterThanOrEqual(120);
    await expect(strip, label).toContainText(status);
  };
  const applyViewport = async ({ width, height, sidebar }) => {
    if (sidebar !== null) await page.evaluate((w) => {
      localStorage.setItem('gate-sidebar-open', 'true');
      localStorage.setItem('gate-sidebar-widths', JSON.stringify({ sessions: w, files: 352 }));
    }, sidebar);
    await page.setViewportSize({ width, height });
    if (sidebar !== null) await page.reload();
    await expect(page.getByRole('group', { name: 'Team tools' })).toBeVisible();
    await selectLongTask();
  };

  for (const spec of cases) {
    await applyViewport(spec);
    await checkLayout(`${spec.width}px (sidebar=${spec.sidebar ?? 'mobile'})`, '0 of 3 done');
  }

  for (const done of heldWorkers) done();
  await expect.poll(() => finishAcceptance !== null).toBe(true);
  for (const spec of cases.slice(3, 7)) {
    await applyViewport(spec);
    await expect(strip).toContainText('Final check');
    await checkLayout(`Final check ${spec.width}px (sidebar=${spec.sidebar})`, 'Final check');
  }

  // Everything stays within reach at the narrowest desktop and widest sidebar.
  await applyViewport({ width: 768, height: 700, sidebar: 520 });
  await teamTool(page, 'Pause team');
  await expect(page.getByText('The team is paused.', { exact: false })).toBeVisible();
  await checkLayout('Paused 768px (sidebar=520)', 'Final check');
  await teamTool(page, 'Resume team');
  await expect(page.getByText('The team is paused.', { exact: false })).toHaveCount(0);
  await teamTool(page, 'Team settings');
  await expect(page.getByRole('form', { name: 'Team settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Team settings' })).toHaveCount(0);

  finishAcceptance();
});

test('multi-recipient questions wrap cleanly without horizontal overflow on narrow screens', async ({ page, gate }) => {
  let asked = false;
  script(gate.native, (member) => {
    if (member === 'lead' && !asked) {
      asked = true;
      return {
        say: 'Please check in on the release checklist.',
        actions: [{ type: 'ask', to: ['backend-dev', 'frontend-dev', 'code-reviewer', 'qa-engineer', 'ux-designer'], text: 'Confirm readiness?' }],
      };
    }
    return { say: 'Ready.', actions: [] };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Group question', goal: 'Test multi-recipient wrapping',
    members: [
      { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
      { handle: 'backend-dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      { handle: 'frontend-dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      { handle: 'code-reviewer', role: 'reviewer', duty: '', serverId, cwd: '/repo' },
      { handle: 'qa-engineer', role: 'tester', duty: '', serverId, cwd: '/repo' },
      { handle: 'ux-designer', role: 'developer', duty: '', serverId, cwd: '/repo' },
    ],
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask everyone to confirm readiness' } })).status()).toBe(201);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Group question/ }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  const askRow = log.locator('article[data-kind="ask"]').first();
  await expect(askRow).toBeVisible();

  for (const [width, height] of [[320, 640], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const lastRecipient = askRow.locator('header').getByRole('button', { name: 'ux-designer', exact: true });
    await expect(lastRecipient).toBeVisible();
    const bounds = await askRow.evaluate((article) => {
      const scroller = article.closest('[role="log"]').parentElement;
      const header = article.querySelector('header');
      const last = [...article.querySelectorAll('header [data-mention]')].at(-1);
      const lastRect = last.getBoundingClientRect();
      return {
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
        scrollerOverflow: scroller.scrollWidth > scroller.clientWidth + 1,
        lastRight: lastRect.right,
        lastLeft: lastRect.left,
        headerRight: header.getBoundingClientRect().right,
        viewport: window.innerWidth,
      };
    });
    expect(bounds.pageOverflow, `${width}px page overflow`).toBe(false);
    expect(bounds.scrollerOverflow, `${width}px chat scroller overflow`).toBe(false);
    expect(bounds.lastLeft, `${width}px last recipient inside left`).toBeGreaterThanOrEqual(0);
    expect(bounds.lastRight, `${width}px last recipient inside header`).toBeLessThanOrEqual(bounds.headerRight + 1);
    expect(bounds.lastRight, `${width}px last recipient inside right`).toBeLessThanOrEqual(bounds.viewport + 1);
  }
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
  await (await openMember(page, 'lead')).getByRole('button', { name: 'Mention', exact: true }).click();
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

// One member's settings are shown at a time.
const member = async (form, name) => {
  // The page for a new team has the same list without parts.
  if (await form.getByRole('tab').count()) await settingsTab(form, 'Members');
  const row = form.locator('.team-roster-row').filter({ has: form.page().locator('strong').getByText(name, { exact: true }) });
  if (await row.getAttribute('aria-current') !== 'true') await row.click();
  return form.getByRole('group', { name: `Member ${name}`, exact: true });
};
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
  await openMember(page, 'developer');
  const popover = page.getByRole('group', { name: 'developer', exact: true });
  await expect(popover.getByText('codex-model', { exact: true })).toBeVisible();
  await expect(popover.getByText('medium', { exact: true })).toBeVisible();
  await closeMembers(page);

  const form = await openTeamSettings(page, 'Team models');
  await settingsTab(form, 'Members');
  await expect(form.getByText(/Catalog temporarily unavailable/)).toHaveCount(1);
  await expect(form.getByRole('button', { name: 'Save team' })).toBeEnabled();
  gate.native.modelError = undefined;
  await form.getByRole('button', { name: 'Retry loading models' }).click();
  let row = await member(form, 'developer');
  await expect(row.getByText('Current model: Studio', { exact: true })).toBeVisible();
  await expect(row.getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
  await expect((await member(form, 'lead')).getByRole('combobox', { name: 'Model', exact: true })).toHaveText('retired-model');
  await expect((await member(form, 'lead')).getByRole('combobox', { name: 'Reasoning effort', exact: true })).toHaveText('previous-effort');
  await expect((await member(form, 'lead')).getByText('Uses the configured settings on the first turn')).toBeVisible();
  row = await member(form, 'developer');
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
  const saved = await member(clear, 'developer');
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
  await settingsTab(form, 'Members');
  expect(await (await initial).json()).toEqual({ models: [] });
  const model = { name: 'Model', exact: true };
  const effort = { name: 'Reasoning effort', exact: true };
  await expect(form.getByRole('combobox', model)).toHaveCount(0);
  expect(modelRequests).toEqual([undefined]);

  for (const [handle, sessionId] of [['developer', 'dev-session'], ['reviewer', 'review-session']]) {
    const { id } = members.find(entry => entry.handle === handle);
    const adopted = await page.request.put(url + '/members/' + id + '/session', { headers, data: { sessionId } });
    expect(adopted.status()).toBe(204);
    await expect((await member(form, handle)).getByRole('combobox', model)).toHaveText('Keep current');
  }
  const lead = await member(form, 'lead');
  await expect(lead.getByRole('combobox', model)).toHaveCount(0);
  await expect(lead.getByRole('combobox', effort)).toHaveCount(0);
  const reviewer = await member(form, 'reviewer');
  await selectMemberSetting(page, reviewer, 'Model', 'Session model');
  await selectMemberSetting(page, reviewer, 'Reasoning effort', 'high');
  const saved = await saveTeamSettings(page, form, url);
  expect(saved.members.find(({ handle }) => handle === 'reviewer')).toMatchObject({ model: 'scoped', effort: 'high' });

  const reopened = await openTeamSettings(page, 'Session models');
  await expect((await member(reopened, 'reviewer')).getByRole('combobox', model)).toHaveText('Session model');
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
  const openDeveloper = () => openMember(page, 'developer');
  const popover = page.getByRole('group', { name: 'developer', exact: true });
  await openDeveloper();
  await expect(popover.getByText('Current model: Opus 5.6', { exact: true })).toBeVisible();
  await expect(popover.getByText('Reasoning effort: not reported by the tool', { exact: true })).toBeVisible();
  expect(detailReads).toEqual(['developer']);
  await closeMembers(page);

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
    await expect((await member(form, 'tester')).getByText("Starts with the tool's own settings", { exact: true })).toBeVisible();
    await expect((await member(form, 'lead')).getByText('Current model: Studio', { exact: true })).toBeVisible();
    await expect((await member(form, 'lead')).getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
    // Only the member on show is read.
    expect(detailReads).toEqual(['developer']);
    const developer = await member(form, 'developer');
    await expect(developer.getByText('Current model: Opus 5.6', { exact: true })).toBeVisible();
    developerRead.resolve();
    await expect(developer.getByText('Current model: session-only-model', { exact: true })).toBeVisible();
    await expect(developer.getByText('Reasoning effort: low', { exact: true })).toBeVisible();
    const reviewer = await member(form, 'reviewer');
    await expect(reviewer.getByRole('status')).toHaveText('Loading session settings…');
    reviewerRead.resolve();
    await expect(reviewer.getByText('Could not load session settings. Reviewer tool is offline.')).toBeVisible();

    expect(detailReads.filter(id => id === 'developer')).toHaveLength(2);
    expect(detailReads.filter(id => id === 'reviewer')).toHaveLength(1);
    const teamRead = page.waitForResponse(response => response.url() === url && response.request().method() === 'GET');
    await page.clock.fastForward(31_000);
    await teamRead;
    expect(detailReads).toHaveLength(3);
    await settingsTab(form, 'General');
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
    await closeMembers(page);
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

test('closing team settings restores the previous scroll position', async ({ page, gate }) => {
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Scroll restore', goal: 'Keep reading position',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true);
  for (let n = 1; n <= 18; n++) {
    const res = await page.request.post(url + '/messages', { headers, data: {
      text: `Message ${n}\n\n${'Long detail line to fill vertical viewport height. '.repeat(6)}`,
    } });
    expect(res.status()).toBe(201);
  }
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Scroll restore/ }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.getByText('Message 18')).toBeVisible();
  const metrics = () => log.evaluate((el) => {
    const scroller = el.parentElement;
    return {
      top: scroller.scrollTop,
      gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      max: scroller.scrollHeight - scroller.clientHeight,
    };
  });
  await expect.poll(async () => (await metrics()).max).toBeGreaterThan(600);
  await expect.poll(async () => (await metrics()).gap).toBeLessThan(60);

  const openHere = async () => {
    await page.getByRole('button', { name: 'Team settings', exact: true }).click();
    return page.getByRole('form', { name: 'Team settings' });
  };

  // At bottom with no new messages -> Cancel and Save stay at bottom (do not jump to scrollTop 0).
  let form = await openHere();
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(async () => (await metrics()).gap).toBeLessThan(60);

  form = await openHere();
  await settingsTab(form, 'General');
  await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Updated goal 0');
  await saveTeamSettings(page, form, url);
  await expect.poll(async () => (await metrics()).gap).toBeLessThan(60);

  // At bottom -> open settings -> new message arrives while open -> Cancel stays at bottom with new message.
  form = await openHere();
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Message 19 while settings open' } })).status()).toBe(201);
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(log.getByText('Message 19 while settings open')).toBeVisible();
  await expect.poll(async () => (await metrics()).gap).toBeLessThan(60);

  // At bottom -> open settings -> new message arrives -> Save stays at bottom.
  form = await openHere();
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Message 20 before save' } })).status()).toBe(201);
  await settingsTab(form, 'General');
  await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Updated goal 1');
  await saveTeamSettings(page, form, url);
  await expect(log.getByText('Message 20 before save')).toBeVisible();
  await expect.poll(async () => (await metrics()).gap).toBeLessThan(60);

  // Scrolled up viewing older messages -> open settings -> new message arrives -> Cancel restores exact position.
  const readingTop = 260;
  await log.evaluate((el, y) => { el.parentElement.scrollTop = y; }, readingTop);
  await expect.poll(async () => Math.round((await metrics()).top)).toBe(readingTop);
  expect((await metrics()).gap).toBeGreaterThan(200);

  form = await openHere();
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Message 21 while scrolled up' } })).status()).toBe(201);
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(async () => Math.abs((await metrics()).top - readingTop)).toBeLessThanOrEqual(4);

  // Scrolled up -> open settings -> Save restores exact position.
  form = await openHere();
  await settingsTab(form, 'General');
  await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Updated goal 2');
  await saveTeamSettings(page, form, url);
  await expect.poll(async () => Math.abs((await metrics()).top - readingTop)).toBeLessThanOrEqual(4);
});

test('closing team settings keeps expanded details open and preserves reading position', async ({ page, gate }) => {
  const longSummary = Array.from({ length: 45 }, (_, i) => `Expanded section marker ${i + 1}: detailed verification paragraph for long summary reading position.`).join('\n\n');
  let planned = false;
  script(gate.native, (member, prompt) => {
    if (prompt.includes('The acceptance check passed')) return { say: '', actions: [{ type: 'report', text: 'Done.' }] };
    if (member === 'lead' && !planned) {
      planned = true;
      return { say: 'Planning work.', actions: [{ type: 'plan', title: 'Long summary', understanding: 'Test details' }, { type: 'assign', key: 'work', to: 'developer', title: 'Write summary', review: false, files: false }] };
    }
    if (member === 'developer') return { say: 'Finished the long report.', actions: [{ type: 'done', summary: longSummary, evidence: ['checked'] }] };
    return { say: 'Noted.', actions: [{ type: 'finish' }] };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Expanded details', goal: 'Keep details open across settings',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Start the long summary task' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).messages.some((m) => m.kind === 'done')).toBe(true);
  expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true);
  for (let n = 1; n <= 12; n++) {
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Follow-up note ${n}\n\n${'Trailing text line. '.repeat(6)}` } })).status()).toBe(201);
  }

  await page.setViewportSize({ width: 1280, height: 640 });
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Expanded details/ }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.getByText('Follow-up note 12')).toBeVisible();

  const summaryToggle = log.locator('[data-kind="done"]').getByText('Full result', { exact: true });
  await summaryToggle.click();
  const details = summaryToggle.locator('..');
  await expect(details).toHaveAttribute('open', '');
  // Opened details show plain text until they are formatted. Only the formatted paragraph has a position of its own.
  const marker = log.locator('p').filter({ hasText: 'Expanded section marker 22:' });
  await expect(marker).toBeVisible();

  // Scroll so the middle of the expanded Full result sits near the top of the viewport.
  const positionOfMarker = () => marker.evaluate((el) => {
    const scroller = el.closest('[role="log"]').parentElement;
    return {
      offset: el.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
    };
  });
  await marker.evaluate((el) => {
    const scroller = el.closest('[role="log"]').parentElement;
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 80;
  });
  await expect.poll(async () => Math.abs((await positionOfMarker()).offset - 80)).toBeLessThanOrEqual(4);
  const before = await positionOfMarker();
  expect(before.scrollTop).toBeGreaterThan(200);

  const openHere = async () => {
    await page.getByRole('button', { name: 'Team settings', exact: true }).click();
    return page.getByRole('form', { name: 'Team settings' });
  };

  // Cancel preserves expanded details and exact reading position inside it.
  let form = await openHere();
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(details).toHaveAttribute('open', '');
  await expect(marker).toBeVisible();
  const afterCancel = await positionOfMarker();
  expect(Math.abs(afterCancel.offset - before.offset)).toBeLessThanOrEqual(4);
  expect(afterCancel.scrollHeight).toBe(before.scrollHeight);

  // Save also preserves expanded details and exact reading position inside it.
  form = await openHere();
  await settingsTab(form, 'General');
  await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Updated goal while reading details');
  await saveTeamSettings(page, form, url);
  await expect(details).toHaveAttribute('open', '');
  await expect(marker).toBeVisible();
  const afterSave = await positionOfMarker();
  expect(Math.abs(afterSave.offset - before.offset)).toBeLessThanOrEqual(4);
  expect(afterSave.scrollHeight).toBe(before.scrollHeight);
});

test('saving team settings waits for fresh data and handles refresh failures without duplicating writes', async ({ page, gate }) => {
  gate.native.models = catalog;
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Refresh guard', goal: 'Original goal',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;

  let putCount = 0;
  let interceptGetAfterPut = 0;
  let refreshMode = 'pass';
  let holdRefresh;
  let refreshStarted;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.path === `/teams/${id}`) {
      if (req.method === 'PUT') {
        putCount++;
        next();
        return;
      }
      if (req.method === 'GET' && putCount >= interceptGetAfterPut && refreshMode !== 'pass') {
        const mode = refreshMode;
        refreshStarted?.();
        if (holdRefresh) await holdRefresh.promise;
        if (mode === 'fail') {
          res.status(500).json({ error: 'Temporary refresh outage' });
          return;
        }
      }
    }
    next();
  };

  try {
    // 1) Save waits for the follow-up GET with button feedback, and reports refresh failure without re-submitting PUT.
    const form = await openTeamSettings(page, 'Refresh guard');
    await settingsTab(form, 'General');
    await form.getByRole('textbox', { name: 'Goal', exact: true }).fill('Saved goal');
    await selectMemberSetting(page, (await member(form, 'developer')), 'Model', 'Quick');

    holdRefresh = deferRead();
    const started = new Promise((resolve) => { refreshStarted = resolve; });
    const putDone = page.waitForResponse(response => response.url() === url && response.request().method() === 'PUT');
    interceptGetAfterPut = 1;
    refreshMode = 'fail';
    await form.getByRole('button', { name: 'Save team', exact: true }).click();
    expect((await putDone).ok()).toBe(true);
    await started;
    // PUT succeeded, GET is still pending: form remains open and shows saving feedback.
    await expect(form).toBeVisible();
    await expect(form.getByRole('button', { name: /Saving/ })).toBeDisabled();

    // Fail the refresh GET: user must be told changes were saved, and retrying must NOT send another PUT.
    holdRefresh.resolve();
    await expect(form.getByRole('alert')).toContainText(/saved/i);
    await expect(form.getByRole('alert')).toContainText('Temporary refresh outage');
    await expect(form.getByRole('button', { name: 'Save team', exact: true })).toHaveCount(0);
    const retry = form.getByRole('button', { name: 'Retry refresh', exact: true });
    await expect(retry).toBeVisible();

    refreshMode = 'pass';
    holdRefresh = undefined;
    refreshStarted = undefined;
    await retry.click();
    await expect(form).toHaveCount(0);
    expect(putCount).toBe(1);

    // Immediately reopening settings shows the refreshed saved values.
    const reopened = await openTeamSettings(page, 'Refresh guard');
    await settingsTab(reopened, 'General');
    await expect(reopened.getByRole('textbox', { name: 'Goal', exact: true })).toHaveValue('Saved goal');
    await expect((await member(reopened, 'developer')).getByRole('combobox', { name: 'Model', exact: true })).toHaveText('Quick');

    // 2) Happy path with slow refresh: form stays open until GET resolves, then closes with fresh state.
    await settingsTab(reopened, 'General');
    await reopened.getByRole('textbox', { name: 'Goal', exact: true }).fill('Second saved goal');
    holdRefresh = deferRead();
    const slowStarted = new Promise((resolve) => { refreshStarted = resolve; });
    const secondPut = page.waitForResponse(response => response.url() === url && response.request().method() === 'PUT');
    interceptGetAfterPut = 2;
    refreshMode = 'hold';
    await reopened.getByRole('button', { name: 'Save team', exact: true }).click();
    expect((await secondPut).ok()).toBe(true);
    await slowStarted;
    await expect(reopened).toBeVisible();
    await expect(reopened.getByRole('button', { name: /Saving/ })).toBeDisabled();
    refreshMode = 'pass';
    holdRefresh.resolve();
    await expect(reopened).toHaveCount(0);
    expect(putCount).toBe(2);

    const after = await openTeamSettings(page, 'Refresh guard');
    await settingsTab(after, 'General');
    await expect(after.getByRole('textbox', { name: 'Goal', exact: true })).toHaveValue('Second saved goal');
  } finally {
    gate.native.beforeApi = undefined;
    holdRefresh?.resolve();
  }
});

test('team settings and member popovers show pending next-turn model settings until they take effect', async ({ page, gate }) => {
  gate.native.models = catalog;
  const nativeThread = gate.native.thread;
  Object.assign(nativeThread, { model: 'codex-model', reasoningEffort: 'medium' });
  const reviewThread = { id: 'review-thread', name: 'Review', cwd: '/repo', updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true, model: 'codex-model', reasoningEffort: 'medium' };
  const threads = script(gate.native, () => ({ say: 'Turn done.' }));
  threads.set(nativeThread.id, { thread: nativeThread, turns: [], items: [{ id: 'previous', type: 'agentMessage', text: 'Existing history' }] });
  threads.set(reviewThread.id, { thread: reviewThread, turns: [], items: [{ id: 'r-prev', type: 'agentMessage', text: 'Review history' }] });
  const serverId = gate.serverUrl.split('/').at(-1);
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Pending models', goal: 'Show next-turn settings',
    members: [
      { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo', model: 'analysis', effort: 'high' },
      { handle: 'developer', role: 'developer', duty: '', serverId, cwd: '/repo' },
      { handle: 'reviewer', role: 'reviewer', duty: '', serverId, cwd: '/repo', model: 'retired-model' },
    ],
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const { members } = await (await page.request.get(url)).json();
  const dev = members.find(({ handle }) => handle === 'developer');
  const rev = members.find(({ handle }) => handle === 'reviewer');
  expect((await page.request.put(url + '/members/' + dev.id + '/session', { headers, data: { sessionId: nativeThread.id } })).status()).toBe(204);
  expect((await page.request.put(url + '/members/' + rev.id + '/session', { headers, data: { sessionId: reviewThread.id } })).status()).toBe(204);

  // Save Analysis / low for developer (currently running Studio / medium).
  const form = await openTeamSettings(page, 'Pending models');
  await expect((await member(form, 'lead')).getByText('Uses the configured settings on the first turn', { exact: true })).toBeVisible();
  await expect((await member(form, 'lead')).getByText(/Next turn:/)).toHaveCount(0);
  await expect((await member(form, 'reviewer')).getByText('Next turn: retired-model', { exact: true })).toBeVisible();
  const devRow = await member(form, 'developer');
  await selectMemberSetting(page, devRow, 'Model', 'Analysis');
  await selectMemberSetting(page, devRow, 'Reasoning effort', 'low');
  await saveTeamSettings(page, form, url);

  // Before developer takes its next turn: both popover and Team Settings show Next turn: Analysis · low.
  await openMember(page, 'developer');
  const popover = page.getByRole('group', { name: 'developer', exact: true });
  await expect(popover.getByText('Current model: Studio', { exact: true })).toBeVisible();
  await expect(popover.getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
  await expect(popover.getByText('Next turn: Analysis · low', { exact: true })).toBeVisible();
  await closeMembers(page);

  const checkPending = await openTeamSettings(page, 'Pending models');
  await expect((await member(checkPending, 'developer')).getByText('Current model: Studio', { exact: true })).toBeVisible();
  await expect((await member(checkPending, 'developer')).getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
  await expect((await member(checkPending, 'developer')).getByText('Next turn: Analysis · low', { exact: true })).toBeVisible();
  await checkPending.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Run one turn for developer so Analysis / low takes effect natively.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Apply model', memberIds: [dev.id] } })).status()).toBe(201);
  await expect(page.getByRole('log').getByText('Turn done.', { exact: true })).toHaveCount(1);

  // Now current session matches saved settings -> Next turn disappears in both popover and Team Settings.
  await openMember(page, 'developer');
  await expect(popover.getByText('Current model: Analysis', { exact: true })).toBeVisible();
  await expect(popover.getByText('Reasoning effort: low', { exact: true })).toBeVisible();
  await expect(popover.getByText(/Next turn:/)).toHaveCount(0);
  await closeMembers(page);

  const afterApply = await openTeamSettings(page, 'Pending models');
  await expect((await member(afterApply, 'developer')).getByText('Current model: Analysis', { exact: true })).toBeVisible();
  await expect((await member(afterApply, 'developer')).getByText('Reasoning effort: low', { exact: true })).toBeVisible();
  await expect((await member(afterApply, 'developer')).getByText(/Next turn:/)).toHaveCount(0);

  // Change ONLY reasoning effort to high -> Next turn shows only the pending effort.
  await selectMemberSetting(page, (await member(afterApply, 'developer')), 'Reasoning effort', 'high');
  await saveTeamSettings(page, afterApply, url);
  await openMember(page, 'developer');
  await expect(popover.getByText('Next turn: high effort', { exact: true })).toBeVisible();
  await closeMembers(page);
});

test('stale team detail responses do not overwrite newer saved settings', async ({ page, gate }) => {
  gate.native.models = catalog;
  const nativeThread = gate.native.thread;
  Object.assign(nativeThread, { model: 'codex-model', reasoningEffort: 'medium' });
  const threads = script(gate.native, () => ({ say: 'Noted.' }));
  threads.set(nativeThread.id, { thread: nativeThread, turns: [], items: [{ id: 'previous', type: 'agentMessage', text: 'Existing history' }] });
  const serverId = gate.serverUrl.split('/').at(-1);
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Out of order', goal: 'Keep fresh snapshot',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const { members } = await (await page.request.get(url)).json();
  const dev = members.find(({ handle }) => handle === 'developer');
  expect((await page.request.put(url + '/members/' + dev.id + '/session', { headers, data: { sessionId: nativeThread.id } })).status()).toBe(204);

  const form = await openTeamSettings(page, 'Out of order');
  await expect((await member(form, 'developer')).getByText('Current model: Studio', { exact: true })).toBeVisible();

  // Hold a pre-save event-triggered GET /teams/:id with the stale pre-save payload.
  const stalePayload = await (await page.request.get(url)).json();
  const staleGate = deferRead();
  let staleHeld;
  const staleArrived = new Promise((resolve) => { staleHeld = resolve; });
  let capturedStale = false;
  let sawSavePut = false;
  let postSaveGets = 0;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.path === `/teams/${id}` && req.method === 'PUT' && req.body?.members) {
      sawSavePut = true;
    }
    if (req.path === `/teams/${id}` && req.method === 'GET') {
      if (!capturedStale) {
        capturedStale = true;
        staleHeld();
        await staleGate.promise;
        res.json(stalePayload);
        return;
      }
      if (sawSavePut) postSaveGets++;
    }
    next();
  };

  try {
    // Trigger a team event from another client so TeamView starts a pre-save GET /teams/:id.
    expect((await page.request.put(url, { headers, data: { goal: 'Event before save' } })).ok()).toBe(true);
    await staleArrived;

    // Now save Quick / low for developer; wait for both save's reload and the post-save event GET to finish.
    await selectMemberSetting(page, (await member(form, 'developer')), 'Model', 'Quick');
    await selectMemberSetting(page, (await member(form, 'developer')), 'Reasoning effort', 'low');
    await saveTeamSettings(page, form, url);
    await expect.poll(() => postSaveGets).toBeGreaterThanOrEqual(2);

    await openMember(page, 'developer');
    const popover = page.getByRole('group', { name: 'developer', exact: true });
    await expect(popover.getByText('Next turn: Quick · low', { exact: true })).toBeVisible();

    // Release the delayed pre-save GET and confirm it cannot clobber the newer saved snapshot.
    const staleResponse = page.waitForResponse(response => response.url() === url && response.request().method() === 'GET');
    staleGate.resolve();
    await staleResponse;
    await page.waitForTimeout(150);
    await expect(popover.getByText('Next turn: Quick · low', { exact: true })).toBeVisible();
    await closeMembers(page);

    await page.getByRole('button', { name: 'Team settings', exact: true }).click();
    const reopened = page.getByRole('form', { name: 'Team settings' });
    await expect((await member(reopened, 'developer')).getByRole('combobox', { name: 'Model', exact: true })).toHaveText('Quick');
    await expect((await member(reopened, 'developer')).getByRole('combobox', { name: 'Reasoning effort', exact: true })).toHaveText('low');
    await expect((await member(reopened, 'developer')).getByText('Next turn: Quick · low', { exact: true })).toBeVisible();
  } finally {
    gate.native.beforeApi = undefined;
    staleGate.resolve();
  }
});

test('open team settings refresh a member session after its next turn without polling idle members', async ({ page, gate }) => {
  gate.native.models = catalog;
  const nativeThread = gate.native.thread;
  Object.assign(nativeThread, { model: 'codex-model', reasoningEffort: 'medium' });
  const leadThread = { id: 'lead-thread', name: 'Lead', cwd: '/repo', updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true, model: 'codex-model', reasoningEffort: 'medium' };
  const threads = script(gate.native, () => ({ say: 'Completed with updated model.' }));
  threads.set(nativeThread.id, { thread: nativeThread, turns: [], items: [{ id: 'previous', type: 'agentMessage', text: 'Existing history' }] });
  threads.set(leadThread.id, { thread: leadThread, turns: [], items: [{ id: 'lead-prev', type: 'agentMessage', text: 'Lead history' }] });
  const serverId = gate.serverUrl.split('/').at(-1);
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: {
    name: 'Live settings', goal: 'Refresh after member turn',
    members: [
      { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
      { handle: 'developer', role: 'developer', duty: '', serverId, cwd: '/repo', model: 'analysis', effort: 'low' },
    ],
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = gate.origin + '/api/teams/' + id;
  const { members } = await (await page.request.get(url)).json();
  const lead = members.find(({ handle }) => handle === 'lead');
  const dev = members.find(({ handle }) => handle === 'developer');
  expect((await page.request.put(url + '/members/' + lead.id + '/session', { headers, data: { sessionId: leadThread.id } })).status()).toBe(204);
  expect((await page.request.put(url + '/members/' + dev.id + '/session', { headers, data: { sessionId: nativeThread.id } })).status()).toBe(204);

  const sessionReads = [];
  gate.native.beforeApi = (req, _res, next) => {
    const match = /\/servers\/[^/]+\/sessions\/([^/?]+)$/.exec(req.path);
    if (req.method === 'GET' && match) sessionReads.push(decodeURIComponent(match[1]));
    next();
  };

  try {
    const form = await openTeamSettings(page, 'Live settings');
    await expect((await member(form, 'lead')).getByText('Current model: Studio', { exact: true })).toBeVisible();
    const devRow = await member(form, 'developer');
    await expect(devRow.getByText('Current model: Studio', { exact: true })).toBeVisible();
    await expect(devRow.getByText('Reasoning effort: medium', { exact: true })).toBeVisible();
    await expect(devRow.getByText('Next turn: Analysis · low', { exact: true })).toBeVisible();

    const beforeDevReads = sessionReads.filter((sid) => sid === nativeThread.id).length;
    const beforeLeadReads = sessionReads.filter((sid) => sid === leadThread.id).length;

    // A normal team event/reload without a member turn must NOT re-read session details.
    const idleReload = page.waitForResponse(response => response.url() === url && response.request().method() === 'GET');
    expect((await page.request.put(url, { headers, data: { goal: 'Still idle' } })).ok()).toBe(true);
    await idleReload;
    await page.waitForTimeout(200);
    expect(sessionReads.filter((sid) => sid === nativeThread.id).length).toBe(beforeDevReads);
    expect(sessionReads.filter((sid) => sid === leadThread.id).length).toBe(beforeLeadReads);

    // Another client triggers developer's next turn while Team Settings stays open.
    expect((await page.request.post(url + '/messages', { headers, data: { text: 'Apply analysis now', memberIds: [dev.id] } })).status()).toBe(201);

    // Without closing Team Settings, developer's summary updates live and Next turn disappears; idle lead is not re-read.
    await expect(devRow.getByText('Current model: Analysis', { exact: true })).toBeVisible();
    await expect(devRow.getByText('Reasoning effort: low', { exact: true })).toBeVisible();
    await expect(devRow.getByText(/Next turn:/)).toHaveCount(0);
    expect(sessionReads.filter((sid) => sid === nativeThread.id).length).toBe(beforeDevReads + 1);
    expect(sessionReads.filter((sid) => sid === leadThread.id).length).toBe(beforeLeadReads);
  } finally {
    gate.native.beforeApi = undefined;
  }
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
  await settingsTab(first, 'General');
  await first.getByRole('textbox', { name: 'Goal', exact: true }).fill('First browser goal');
  await (await member(first, 'developer')).getByLabel('Duty', { exact: true }).fill('First browser duty');
  await (await member(first, 'tester')).getByRole('button', { name: 'Remove tester from team' }).click();

  await settingsTab(second, 'General');
  await second.getByLabel('Team name', { exact: true }).fill('Renamed elsewhere');
  await second.getByRole('textbox', { name: 'Goal', exact: true }).fill('Second browser goal');
  await second.getByRole('button', { name: 'Open handbook' }).click();
  await other.getByRole('button', { name: 'Edit as text' }).click();
  await other.getByRole('textbox', { name: 'Handbook as text' }).fill('Second browser handbook');
  await other.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(other.locator('.team-book p').filter({ hasText: 'Second browser handbook' })).toBeVisible();
  await other.getByRole('button', { name: 'Close handbook' }).click();
  await teamTool(other, 'Team settings');
  await (await member(second, 'developer')).getByLabel('Duty', { exact: true }).fill('Second browser duty');
  await (await member(second, 'developer')).getByLabel('Working directory').fill('/repo/updated');
  await (await member(second, 'reviewer')).getByLabel('Duty', { exact: true }).fill('Changed elsewhere');
  await settingsTab(second, 'Members');
  await second.getByRole('button', { name: 'Add member' }).click();
  await other.getByRole('dialog', { name: 'Add a member' }).getByRole('button', { name: /^Developer/ }).click();
  await (await member(second, 'developer-2')).getByLabel('Name', { exact: true }).fill('newcomer');
  await saveTeamSettings(other, second, url);
  await saveTeamSettings(page, first, url);

  const saved = await (await page.request.get(url)).json();
  expect(saved.members.filter(({ removed }) => !removed).map(({ handle }) => handle)).toEqual(['lead', 'developer', 'reviewer', 'newcomer']);
  expect(saved.team).toMatchObject({ name: 'Renamed elsewhere', goal: 'First browser goal', handbook: 'Second browser handbook' });
  expect(saved.members.find(({ handle }) => handle === 'developer')).toMatchObject({ duty: 'First browser duty', cwd: '/repo/updated' });
  expect(saved.members.find(({ handle }) => handle === 'reviewer')?.duty).toBe('Changed elsewhere');
  expect(saved.members.find(({ handle }) => handle === 'tester')?.removed).toBe(true);

  const rename = await openTeamSettings(page, 'Renamed elsewhere');
  await settingsTab(rename, 'General');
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
    const current = (await response.json()).members?.find(({ handle }) => handle === 'developer');
    return current && Object.entries(configuration).every(([field, value]) => current[field] === value);
  });
  const setConfiguration = async (configuration) => {
    const members = (await roster()).map(entry => entry.handle === 'developer' ? { ...entry, ...configuration } : entry);
    const refreshed = waitForConfiguration(configuration);
    expect((await page.request.put(url, { headers, data: { members } })).ok()).toBe(true);
    await refreshed;
  };
  const changeTool = async (form, label) => {
    await (await member(form, 'developer')).getByRole('combobox', { name: 'Tool and server' }).click();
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
  await (await member(directory, 'developer')).getByLabel('Working directory').fill('/my-repo');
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
    await selectMemberSetting(page, (await member(edit, 'developer')), field, label);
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
  await settingsTab(reverted, 'General');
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
  await (await member(edit, 'developer')).getByLabel('Duty', { exact: true }).fill('Keep this edit');
  const remove = await openTeamSettings(other, 'Removing members');
  await (await member(remove, 'developer')).getByRole('button', { name: 'Remove developer from team', exact: true }).click();
  await (await member(remove, 'reviewer')).getByRole('button', { name: 'Remove reviewer from team', exact: true }).click();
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

  await chooseTask(page, 1);
  await input.clear();
  await input.fill('@');
  await expect(suggestions()).toHaveText([/lead/, /developer/, /tester/, /all/]);
  await expect(page.getByRole('option', { name: 'tester-2', exact: true })).toHaveCount(0);
  await submit('Follow-up for everyone', ids('lead', 'developer', 'tester'), firstTask.id);
  await expect(log.getByText('Reply from tester.', { exact: true })).toBeVisible();
  await chooseTask(page, 2);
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

async function withTeamRepo(gate, run) {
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
    await run(repo, git);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const small of [false, true]) test(small
  ? 'a direct mention for a small change uses the review as the only final check'
  : 'a direct mention starts work before the lead joins for the final report', async ({ page, gate }) => {
  await withTeamRepo(gate, async (repo, git) => {
    const turns = [];
    script(gate.native, (member, prompt) => {
      turns.push(member);
      if (member === 'lead') return { actions: [{ type: 'report', text: 'Greeting integrated.' }] };
      if (member !== 'developer') return { actions: [{ type: 'approve', evidence: ['Read greeting.txt'] }] };
      if (prompt.includes('"type":"start"')) {
        return { say: 'Adding the greeting.', actions: [{ type: 'start', title: 'Add greeting', detail: 'Write greeting.txt', files: true, ...(small && { small: true }) }] };
      }
      const directory = /^Directory for this task: (.+) \(Git worktree/m.exec(prompt)?.[1];
      if (!directory?.startsWith(join(repo, '..', '.gate-worktrees', 'repo-team-'))) throw new Error('Missing assignment worktree');
      writeFileSync(join(directory, 'greeting.txt'), 'Hello');
      git(directory, 'add', 'greeting.txt');
      git(directory, 'commit', '-m', 'Add greeting');
      return { actions: [{ type: 'done', summary: 'Wrote the greeting.' }] };
    });
    await gate.open(page);
    const serverId = gate.serverUrl.split('/').at(-1);
    const members = ['lead', 'developer', 'reviewer', 'tester'].map(role => ({ handle: role, role, duty: '', serverId, cwd: repo }));
    const created = await page.request.post(gate.origin + '/api/teams', { headers: { Origin: gate.origin },
      data: { name: 'Greetings', goal: 'Write greetings', members } });
    expect(created.ok()).toBe(true);
    const { id } = await created.json();
    await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: 'Greetings' }).click();
    await page.getByRole('textbox', { name: 'Message the team' }).fill('@developer Add greeting.txt');
    await page.getByRole('button', { name: 'Send to developer', exact: true }).click();
    const log = page.getByRole('log', { name: 'Group messages' });
    await expect(log.locator('[data-kind="report"]')).toContainText('Greeting integrated.');
    await expect(log.locator('[data-kind="plan"]')).toContainText('Add greeting');
    await expect(log.getByText('Final check passed', { exact: true })).toBeVisible();
    expect(turns).toEqual(['developer', 'developer', 'reviewer', ...(small ? [] : ['tester']), 'lead']);
    const { tasks, messages } = await (await page.request.get(gate.origin + '/api/teams/' + id)).json();
    expect(messages.filter(m => m.kind === 'approve')).toHaveLength(small ? 1 : 2);
    expect(messages.find(m => m.kind === 'report').payload.evidence).toEqual(['Read greeting.txt']);
    expect(git(tasks[0].workspaces[0].directory, 'show', 'HEAD:greeting.txt')).toBe('Hello');
    expect(git(repo, 'ls-files')).toBe('');
  });
});

test('two members edit separate worktrees before Gate integrates either assignment', async ({ page, gate }) => {
  await withTeamRepo(gate, async (repo, git) => {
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
  });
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

test('question dock keeps buried open questions visible and answerable without scrolling', async ({ page, gate }) => {
  let asked = false;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && !asked && prompt.includes('Need approval')) {
      asked = true;
      return { say: 'Waiting on your choice.', actions: [{ type: 'ask_user', text: 'Deploy to staging first?', options: ['Yes, staging', 'No, skip'] }] };
    }
    if (prompt.includes('Follow-up chatter')) return { say: 'Acknowledged chatter.', actions: [{ type: 'finish' }] };
    return { say: 'Proceeding with staging.', actions: [{ type: 'finish' }] };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Dock check', goal: 'Keep open questions reachable',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  // Trigger an open question on task #1.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Need approval' } })).status()).toBe(201);
  await expect.poll(async () => {
    const detail = await (await page.request.get(url)).json();
    return detail.messages.filter((m) => m.kind === 'question' && m.payload.open).length;
  }).toBe(1);

  // Send 35 follow-up requests -> 70+ messages (user + lead reply each), burying the question far above the fold.
  for (let i = 1; i <= 35; i++) {
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Follow-up chatter ${i}` } })).status()).toBe(201);
  }
  await expect.poll(async () => {
    const detail = await (await page.request.get(url)).json();
    return detail.messages.length;
  }, { timeout: 20_000 }).toBeGreaterThanOrEqual(70);

  // Open the team fresh at 768x700 — without scrolling, the buried question must be visible and answerable in the dock.
  await page.setViewportSize({ width: 768, height: 700 });
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Dock check/ }).click();
  await expect(page.getByRole('log', { name: 'Group messages' }).getByText('Acknowledged chatter.').last()).toBeVisible();

  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('Deploy to staging first?');
  await expect(dock).toContainText('lead');
  await expect(dock).toContainText('#1');
  // In-chat open question keeps an Answer button instead of duplicating the form.
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.getByLabel('Your answer', { exact: true })).toHaveCount(0);
  await expect(log.getByRole('button', { name: 'Yes, staging', exact: true })).toHaveCount(0);

  const option = dock.getByRole('button', { name: 'Yes, staging', exact: true });
  await expect(option).toBeVisible();
  const inView = await option.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight && r.height > 0;
  });
  expect(inView).toBe(true);

  await option.click();
  await expect(dock).toHaveCount(0);
  await expect.poll(async () => {
    const detail = await (await page.request.get(url)).json();
    return detail.messages.filter((m) => m.kind === 'question' && m.payload.open).length;
  }).toBe(0);
});

test('question dock supports multiple questions, task filters, drafts, jump, collapse, focus, reading position, and responsive themes', async ({ page, gate }) => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const longPrompt = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}: detailed rollout check for staging, metrics, rollback steps, and permissions.`).join('\n\n');
  const longPrompt2 = Array.from({ length: 14 }, (_, i) => `Branch check ${i + 1}: confirm release branch vs main branch policy, freeze window, and tag conventions.`).join('\n\n');
  let qCount = 0;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('Ask long one') && qCount === 0) {
      qCount = 1;
      return { say: 'Need rollout choice.', actions: [{ type: 'ask_user', text: longPrompt, options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    if (member === 'lead' && prompt.includes('Ask second one') && qCount === 1) {
      qCount = 2;
      return { say: 'Need branch choice.', actions: [{ type: 'ask_user', text: longPrompt2, options: ['Release branch', 'Main branch'] }] };
    }
    if (member === 'lead' && prompt.includes('Ask third one') && qCount === 2) {
      qCount = 3;
      return { say: 'One more check.', actions: [{ type: 'ask_user', text: 'Notify QA channel too?', options: ['Notify QA', 'Skip notice'] }] };
    }
    return { say: 'Noted.', actions: [{ type: 'finish' }] };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Multi dock', goal: 'Test full dock workflow',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  // Create two open questions in two separate tasks, plus chatter so the log is scrollable.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask long one' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask second one' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(2);
  for (let i = 1; i <= 15; i++) {
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Status update ${i}` } })).status()).toBe(201);
  }
  await expect.poll(async () => (await (await page.request.get(url)).json()).messages.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(34);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Multi dock/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('1 of 2');
  await expect(dock).toContainText('Paragraph 1:');
  await expect(dock).toContainText('#1');

  // Filtering to task #2 must still show task #1's open question in the dock.
  await chooseTask(page, 2);
  await expect(dock).toContainText('1 of 2');
  await expect(dock).toContainText('#1');

  // Clicking "View in chat" on #1 while filtered to #2 clears the filter and scrolls #1 into view.
  await dock.getByRole('button', { name: 'View question in chat', exact: true }).click();
  const firstQuestionRow = log.locator('article[data-kind="question"]').filter({ hasText: 'Paragraph 1:' }).first();
  await expect(firstQuestionRow).toBeVisible();
  await expect(firstQuestionRow.getByRole('button', { name: 'Answer', exact: true })).toBeVisible();
  await expect(firstQuestionRow.getByLabel('Your answer', { exact: true })).toHaveCount(0);

  // Check max(40%, 20rem) height cap, internal scrolling, visible options, and zero overflow across 320, 390, 768, 1440 in light and dark themes.
  for (const [width, height, dark] of [[320, 640, false], [390, 844, true], [768, 700, false], [1440, 900, true]]) {
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.setItem('gate-dark-mode', String(isDark));
    }, dark);
    await page.setViewportSize({ width, height });
    const check = await dock.evaluate((section) => {
      const main = section.closest('main');
      const body = section.querySelector('[aria-label="Question text"]');
      const option = section.querySelector('button[data-variant="outline"]');
      const answerInput = section.querySelector('input[aria-label="Your answer"]');
      const mainH = main.getBoundingClientRect().height;
      const dockH = section.getBoundingClientRect().height;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      return {
        dockH,
        maxH: Math.max(mainH * 0.4, 20 * rem),
        bodyScrolls: body.scrollHeight > body.clientHeight,
        optionInView: option.getBoundingClientRect().bottom <= window.innerHeight + 1,
        inputInView: answerInput.getBoundingClientRect().bottom <= window.innerHeight + 1,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(check.dockH, `${width}x${height} dock height <= max(40%, 20rem)`).toBeLessThanOrEqual(check.maxH + 2);
    expect(check.bodyScrolls, `${width}x${height} long question scrolls internally`).toBe(true);
    expect(check.optionInView, `${width}x${height} option stays visible`).toBe(true);
    expect(check.inputInView, `${width}x${height} input stays visible`).toBe(true);
    expect(check.overflow, `${width}x${height} no horizontal overflow`).toBe(false);
  }

  // Restore desktop light theme for interactive draft, focus, and scroll checks.
  await page.evaluate(() => {
    document.documentElement.classList.remove('dark');
    localStorage.setItem('gate-dark-mode', 'false');
  });
  await page.setViewportSize({ width: 1024, height: 768 });

  // Draft text + attached image persist across switching questions, collapsing, new messages, and navigating away and back.
  const answerInput = dock.getByLabel('Your answer', { exact: true });
  await answerInput.fill('Draft for question one');
  await answerInput.evaluate((target, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], 'proof.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
    target.dispatchEvent(event);
  }, [...pngBytes]);
  await expect(dock.getByLabel('Answer images', { exact: true }).getByRole('img', { name: 'proof.png' })).toBeVisible();

  // With 3 options AND an attached image, question text remains readable and Answer button is clickable across 320x640, 768x700 (default sidebar open), and 844x390 landscape.
  for (const [width, height, label] of [[320, 640, '320x640'], [768, 700, '768x700'], [844, 390, '844x390 landscape']]) {
    await page.setViewportSize({ width, height });
    // The media query change updates React state asynchronously. Measure the resulting layout.
    await expect(page.locator('textarea[aria-label="Message the team"]')).toBeVisible({ visible: height > 500 });
    const tight = await dock.evaluate((section) => {
      const dockRect = section.getBoundingClientRect();
      const body = section.querySelector('[aria-label="Question text"]');
      const optionBtn = section.querySelector('.question-dock-options button');
      const answerBtn = section.querySelector('form button[type="submit"], form button:not([type])');
      const answerInputEl = section.querySelector('input[aria-label="Your answer"]');
      const composerEl = document.querySelector('textarea[aria-label="Message the team"]');
      const btnRect = answerBtn.getBoundingClientRect();
      const inputRect = answerInputEl.getBoundingClientRect();
      const optionRect = optionBtn.getBoundingClientRect();
      const composerRect = composerEl.getBoundingClientRect();
      const hitBtn = document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2);
      const hitOpt = document.elementFromPoint(optionRect.left + optionRect.width / 2, optionRect.top + optionRect.height / 2);
      return {
        bodyH: body.getBoundingClientRect().height,
        bodyScrolls: body.scrollHeight > body.clientHeight,
        inputInsideDock: inputRect.bottom <= dockRect.bottom + 1,
        btnInsideDock: btnRect.bottom <= dockRect.bottom + 1,
        composerHidden: composerRect.height === 0,
        inputAboveComposer: composerRect.height === 0 || inputRect.bottom <= composerRect.top + 1,
        btnAboveComposer: composerRect.height === 0 || btnRect.bottom <= composerRect.top + 1,
        btnHit: hitBtn === answerBtn || answerBtn.contains(hitBtn),
        optHit: hitOpt === optionBtn || optionBtn.contains(hitOpt),
      };
    });
    expect(tight.bodyH, `${label}: readable question body height`).toBeGreaterThanOrEqual(71);
    expect(tight.bodyScrolls, `${label}: question body scrolls`).toBe(true);
    expect(tight.inputInsideDock, `${label}: answer input inside dock`).toBe(true);
    expect(tight.btnInsideDock, `${label}: Answer button inside dock`).toBe(true);
    expect(tight.composerHidden, `${label}: composer hidden when height <= 500`).toBe(height <= 500);
    expect(tight.inputAboveComposer, `${label}: answer input above composer`).toBe(true);
    expect(tight.btnAboveComposer, `${label}: Answer button above composer`).toBe(true);
    expect(tight.btnHit, `${label}: Answer button center clickable`).toBe(true);
    expect(tight.optHit, `${label}: first option center clickable`).toBe(true);
  }
  await page.setViewportSize({ width: 1024, height: 768 });

  // Keyboard: Tab from Collapse button lands on Question text region and PageDown scrolls it (including WebKit).
  const questionBody = dock.getByRole('region', { name: 'Question text' });
  await dock.getByRole('button', { name: 'Collapse questions', exact: true }).focus();
  await page.keyboard.press('Tab');
  expect(await questionBody.evaluate((el) => document.activeElement === el)).toBe(true);
  await page.keyboard.press('PageDown');
  await expect.poll(() => questionBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // Switching to question 2 resets question body scrollTop to 0 so the beginning is never skipped.
  await dock.getByRole('button', { name: 'Next question', exact: true }).click();
  await expect(dock).toContainText('2 of 2');
  await expect(dock).toContainText('Branch check 1:');
  expect(await dock.getByRole('region', { name: 'Question text' }).evaluate((el) => el.scrollTop)).toBe(0);
  await dock.getByLabel('Your answer', { exact: true }).fill('Draft for question two');
  await dock.getByRole('button', { name: 'Previous question', exact: true }).click();
  await expect(dock).toContainText('1 of 2');

  // Activating the in-chat Answer button for the ALREADY-active expanded question moves focus immediately
  // without leaving a stale focus flag that could later steal focus when a 3rd question arrives.
  const firstInChatAnswer = firstQuestionRow.getByRole('button', { name: 'Answer', exact: true });
  await firstInChatAnswer.focus();
  await page.keyboard.press('Enter');
  expect(await answerInput.evaluate((el) => document.activeElement === el)).toBe(true);

  await dock.getByRole('button', { name: 'Next question', exact: true }).click();
  await expect(dock).toContainText('2 of 2');
  await expect(dock).toContainText('Branch check 1:');

  // Collapse dock, click in-chat Answer button on #1 -> expands and selects #1 with its draft intact.
  await dock.getByRole('button', { name: 'Collapse questions', exact: true }).click();
  const collapsedToggle = dock.getByRole('button', { name: 'Expand questions', exact: true });
  await expect(collapsedToggle).toContainText('2 questions');
  await expect(collapsedToggle).toContainText('Branch check 1:');
  await firstQuestionRow.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(dock).toContainText('1 of 2');
  await expect(dock.getByLabel('Your answer', { exact: true })).toHaveValue('Draft for question one');
  await expect(dock.getByLabel('Answer images', { exact: true }).getByRole('img', { name: 'proof.png' })).toBeVisible();

  // Navigate away to another view and return -> both per-question drafts remain.
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Questions needing your answer' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Multi dock/ }).click();
  await expect(dock.getByLabel('Your answer', { exact: true })).toHaveValue('Draft for question one');
  await expect(dock.getByLabel('Answer images', { exact: true }).getByRole('img', { name: 'proof.png' })).toBeVisible();
  await dock.getByRole('button', { name: 'Next question', exact: true }).click();
  await expect(dock.getByLabel('Your answer', { exact: true })).toHaveValue('Draft for question two');
  await dock.getByRole('button', { name: 'Previous question', exact: true }).click();

  // Reading position stays pinned while scrolled up across collapse, expand, and answering.
  const midRow = log.locator('article').filter({ hasText: 'Status update 6' }).first();
  await midRow.scrollIntoViewIfNeeded();
  const topBefore = await steadyTop(midRow);
  await dock.getByRole('button', { name: 'Collapse questions', exact: true }).click();
  const topAfterCollapse = await midRow.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(topAfterCollapse - topBefore)).toBeLessThanOrEqual(2);

  // Focusing composer while collapsed and receiving a 3rd question re-expands WITHOUT stealing focus.
  const composer = page.getByRole('textbox', { name: 'Message the team' });
  await composer.focus();
  await composer.fill('Still typing in composer');
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask third one' } })).status()).toBe(201);
  await expect(dock).toContainText('1 of 3');
  await expect(dock.getByLabel('Your answer', { exact: true })).toBeVisible();
  expect(await composer.evaluate((el) => document.activeElement === el)).toBe(true);
  const topAfterReexpand = await midRow.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(topAfterReexpand - topBefore)).toBeLessThanOrEqual(2);

  // On mobile (390px), focusing the lower composer collapses the dock so it does not cover the input.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dock.getByRole('button', { name: 'Collapse questions', exact: true })).toBeVisible();
  await composer.click();
  await expect(dock.getByRole('button', { name: 'Expand questions', exact: true })).toBeVisible();
  await dock.getByRole('button', { name: 'Expand questions', exact: true }).click();
  await page.setViewportSize({ width: 1024, height: 768 });

  // At 390x844, scroll question 1 all the way to the bottom, then submit -> auto-advancing to question 2 starts at scrollTop 0.
  await page.setViewportSize({ width: 390, height: 844 });
  await dock.getByRole('region', { name: 'Question text' }).evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await dock.getByRole('region', { name: 'Question text' }).evaluate((el) => el.scrollTop)).toBeGreaterThan(50);
  await dock.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(dock).toContainText('1 of 2');
  await expect(dock).toContainText('Branch check 1:');
  expect(await dock.getByRole('region', { name: 'Question text' }).evaluate((el) => el.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 1024, height: 768 });
  await dock.getByRole('button', { name: 'Release branch', exact: true }).click();
  await expect(dock).toContainText('Notify QA channel too?');
  await expect(dock.getByRole('button', { name: 'Next question', exact: true })).toHaveCount(0);

  // Measure midRow right before answering the final (below-fold) question: dock disappearing must not shift reading position.
  await midRow.scrollIntoViewIfNeeded();
  const topBeforeDisappear = await steadyTop(midRow);
  await dock.getByRole('button', { name: 'Notify QA', exact: true }).click();
  await expect(dock).toHaveCount(0);
  const topAfterDone = await midRow.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(topAfterDone - topBeforeDisappear)).toBeLessThanOrEqual(2);
});

test('question dock handles Gate questions, failed/settled answers, unloaded-page jump, and legacy Gate without questions field', async ({ page, gate }) => {
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.__dockMock = { stripQuestions: false, failAnswerOnce: false, fakeUnloadedId: null, failOlder: false };
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (window.__dockMock.failAnswerOnce && method === 'POST' && /\/api\/teams\/[^/]+\/messages\/\d+\/answer$/.test(url)) {
        window.__dockMock.failAnswerOnce = false;
        return new Response(JSON.stringify({ error: 'Temporary network failure' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      if (window.__dockMock.failOlder && method === 'GET' && /\/api\/teams\/[^/]+\?before=/.test(url)) {
        return new Response(JSON.stringify({ error: 'History page unavailable' }), { status: 502, headers: { 'Content-Type': 'application/json' } });
      }
      // A legacy server always sends full pages and has no version protocol.
      if (window.__dockMock.stripQuestions && init?.headers) {
        const headers = new Headers(init.headers);
        headers.delete('X-Gate-Team-Version');
        init = { ...init, headers };
      }
      const res = await nativeFetch(input, init);
      if (method === 'GET' && /\/api\/teams\/[^/?]+(\?before=\d+)?$/.test(url) && res.ok) {
        const clone = res.clone();
        const body = await clone.json();
        const isOlder = url.includes('?before=');
        if (window.__dockMock.stripQuestions) {
          delete body.questions;
        }
        // Only pages have a cutoff. A delta may edit an older, already loaded row.
        if (!body.delta && window.__dockMock.fakeUnloadedId !== null) {
          const targetId = window.__dockMock.fakeUnloadedId;
          if (!isOlder) {
            body.messages = body.messages.filter((m) => m.id > targetId);
            body.hasMore = true;
          } else {
            body.hasMore = false;
          }
        }
        return new Response(JSON.stringify(body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
      }
      return res;
    };
  });

  let leadTurns = 0;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('The user asked, in their own words:\n"""\nLegacy check\n"""')) {
      return { say: 'Legacy question.', actions: [{ type: 'ask_user', text: 'Continue on older Gate?', options: ['Proceed', 'Cancel'] }] };
    }
    if (member === 'lead' && prompt.includes('The user asked, in their own words:\n"""\nTrigger gate failure\n"""')) {
      leadTurns++;
      return { say: 'Ok.', actions: [{ type: 'finish' }] };
    }
    return { say: 'Done.', actions: [{ type: 'finish' }] };
  });
  // Force Gate's own "Could not finish this turn" question by rejecting the first turn/start with an error.
  const baseReq = gate.native.request;
  let failTurnOnce = true;
  gate.native.request = (method, params) => {
    if (method === 'turn/start' && failTurnOnce && params?.input?.some((p) => p.text?.includes('Trigger gate failure'))) {
      failTurnOnce = false;
      throw new Error('simulated transport drop');
    }
    return baseReq(method, params);
  };

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Edge dock', goal: 'Test edge cases',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  // 1. Gate's own "Could not finish this turn" question appears in the dock and can be answered.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Trigger gate failure' } })).status()).toBe(201);
  await expect.poll(async () => {
    const detail = await (await page.request.get(url)).json();
    return detail.questions.find((q) => q.from === 'gate')?.id ?? null;
  }).not.toBeNull();
  const gateQuestionId = (await (await page.request.get(url)).json()).questions.find((q) => q.from === 'gate').id;
  // Post a newer message so the newest page has a message after gateQuestionId while gateQuestionId is simulated on an older page.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Newer ping' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).messages.some((m) => m.id > gateQuestionId)).toBe(true);

  // Test unloaded-page jump: hide messages <= gateQuestionId from newest page, verify error first then successful auto-load & scroll!
  await page.evaluate((qid) => { window.__dockMock.fakeUnloadedId = qid; window.__dockMock.failOlder = true; }, gateQuestionId);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Edge dock/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  await expect(dock).toContainText('Gate');
  await expect(dock).toContainText(/could not finish this turn/i);
  await dock.getByRole('button', { name: 'View question in chat', exact: true }).click();
  await expect(dock.getByRole('alert')).toContainText('History page unavailable');

  await page.evaluate(() => { window.__dockMock.failOlder = false; });
  await dock.getByRole('button', { name: 'View question in chat', exact: true }).click();
  const gateRow = page.getByRole('log', { name: 'Group messages' }).locator(`[data-message-id="${gateQuestionId}"]`);
  await expect(gateRow).toBeVisible();
  await expect(gateRow).toContainText('Needs you');
  await expect(gateRow.getByRole('button', { name: 'Answer', exact: true })).toBeVisible();

  // Answer Gate's question while fakeUnloadedId keeps it on an older page outside newest messages:
  // the already-loaded older row must immediately sync to Answered and remove its Answer button.
  await dock.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect(gateRow).toContainText('Answered');
  await expect(gateRow.getByRole('button', { name: 'Answer', exact: true })).toHaveCount(0);
  await expect.poll(() => leadTurns).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => { window.__dockMock.fakeUnloadedId = null; });

  // 2. On mobile (390px) with 0 open questions, typing in the composer when the 1st question arrives keeps it collapsed to one row.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileComposer = page.getByRole('textbox', { name: 'Message the team' });
  await mobileComposer.click();
  await mobileComposer.fill('Typing before first question');
  await page.evaluate(() => { window.__dockMock.stripQuestions = true; });
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Legacy check' } })).status()).toBe(201);
  await expect(dock).toBeVisible();
  await expect(dock.getByRole('button', { name: 'Expand questions', exact: true })).toBeVisible();
  expect(await mobileComposer.evaluate((el) => document.activeElement === el)).toBe(true);
  await dock.getByRole('button', { name: 'Expand questions', exact: true }).click();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(dock).toContainText('Continue on older Gate?');

  const input = dock.getByLabel('Your answer', { exact: true });
  await input.fill('My preserved answer');
  await page.evaluate(() => { window.__dockMock.failAnswerOnce = true; });
  await dock.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(dock.getByRole('alert')).toContainText('Temporary network failure');
  await expect(input).toHaveValue('My preserved answer');

  // 3. Another client answers while the user is drafting -> normal event refresh shows an explicit notice without needing another click.
  const legacyQ = (await (await page.request.get(url)).json()).questions[0];
  expect((await page.request.post(`${url}/messages/${legacyQ.id}/answer`, { headers, data: { text: 'Proceed' } })).status()).toBe(204);
  await expect(page.getByRole('status').filter({ hasText: 'That question was already answered elsewhere.' })).toBeVisible();
  await expect(dock).toHaveCount(0);
});

test('question dock meets height, visibility, scroll-reset, and keyboard focus rules across all 7 viewports', async ({ page, gate }) => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const longText = (prefix) => Array.from({ length: 14 }, (_, i) =>
    `${prefix} ${i + 1}: confirm staging rollout, rollback plan, metrics, and permissions before proceeding.`).join('\n\n');
  let round = 0;
  script(gate.native, (member, prompt) => {
    const firstMatch = /The user asked, in their own words:\n"""\nViewport (\d+) first\n"""/.exec(prompt);
    if (member === 'lead' && firstMatch) {
      round = Number(firstMatch[1]);
      return { say: `Q1 r${round}`, actions: [{ type: 'ask_user', text: longText(`First-r${round}`), options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    const secondMatch = /The user asked, in their own words:\n"""\nViewport (\d+) second\n"""/.exec(prompt);
    if (member === 'lead' && secondMatch) {
      round = Number(secondMatch[1]);
      return { say: `Q2 r${round}`, actions: [{ type: 'ask_user', text: longText(`Second-r${round}`), options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Ok.', actions: [{ type: 'finish' }] };
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Matrix dock', goal: 'Verify 7 viewports',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Matrix dock/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const composer = page.getByRole('textbox', { name: 'Message the team' });

  // Seed composer draft text + image so we can verify hiding the composer at height <= 500 preserves both.
  await composer.fill('Saved composer draft');
  await composer.evaluate((target, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], 'composer.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
    target.dispatchEvent(event);
  }, [...pngBytes]);
  await expect(page.getByLabel('Attached images', { exact: true }).getByRole('img', { name: 'composer.png' })).toBeVisible();
  await composer.blur();

  const viewports = [
    [320, 640],
    [390, 844],
    [768, 390],
    [768, 700],
    [844, 390],
    [1024, 540],
    [1440, 900],
  ];

  const pasteIntoAnswer = async (input) => {
    await input.evaluate((target, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], 'proof.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
      target.dispatchEvent(event);
    }, [...pngBytes]);
  };

  const assertFirstParagraphVisible = async (expectedPrefix, label) => {
    const check = await dock.evaluate((section, prefix) => {
      const dockRect = section.getBoundingClientRect();
      const body = section.querySelector('[aria-label="Question text"]');
      const bodyRect = body.getBoundingClientRect();
      const firstP = body.querySelector('p');
      const pRect = firstP?.getBoundingClientRect();
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const visibleTop = Math.max(bodyRect.top, dockRect.top, 0);
      const visibleBottom = Math.min(bodyRect.bottom, dockRect.bottom, window.innerHeight);
      return {
        dockScrollTop: section.scrollTop,
        bodyScrollTop: body.scrollTop,
        visibleBodyH: visibleBottom - visibleTop,
        minBodyH: 4.5 * rem - 1,
        firstText: firstP?.textContent ?? '',
        firstVisible: !!pRect && pRect.top >= visibleTop - 1 && pRect.top < visibleBottom - 8 && pRect.bottom > visibleTop + 8,
        matchesPrefix: (firstP?.textContent ?? '').includes(prefix),
      };
    }, expectedPrefix);
    expect(check.dockScrollTop, `${label}: dock scrollTop reset`).toBe(0);
    expect(check.bodyScrollTop, `${label}: body scrollTop reset`).toBe(0);
    expect(check.visibleBodyH, `${label}: visible question body >= 4.5rem`).toBeGreaterThanOrEqual(check.minBodyH);
    expect(check.matchesPrefix, `${label}: first paragraph text`).toBe(true);
    expect(check.firstVisible, `${label}: first paragraph actually visible in clip rect`).toBe(true);
  };

  for (let idx = 0; idx < viewports.length; idx++) {
    const [width, height] = viewports[idx];
    const r = idx + 1;
    const label = `${width}x${height}`;

    if (width >= 768) {
      await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    }
    await page.setViewportSize({ width, height });

    expect((await page.request.post(url + '/messages', { headers, data: { text: `Viewport ${r} first` } })).status()).toBe(201);
    await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Viewport ${r} second` } })).status()).toBe(201);
    await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(2);

    await expect(dock).toBeVisible();
    await expect(dock).toContainText('1 of 2');
    await expect(dock).toContainText(`First-r${r} 1:`);

    // Attach 1 image to the answer and fill text so the Answer button is enabled and clickable.
    const answerInput = dock.getByLabel('Your answer', { exact: true });
    await answerInput.fill(`Answer r${r}`);
    await pasteIntoAnswer(answerInput);
    await expect(dock.getByLabel('Answer images', { exact: true }).getByRole('img', { name: 'proof.png' })).toBeVisible();

    // Check first paragraph visibility & >= 4.5rem visible body height.
    await assertFirstParagraphVisible(`First-r${r} 1:`, `${label} Q1 initial`);

    // Check all 3 options (horizontally scrolling if needed), image, input, and Answer button are inside dock, unclipped, clickable, and page has no overflow.
    const controls = await dock.evaluate((section) => {
      const dockRect = section.getBoundingClientRect();
      const insideDock = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= dockRect.top - 1 && r.bottom <= dockRect.bottom + 1
          && r.left >= dockRect.left - 1 && r.right <= dockRect.right + 1 && r.bottom <= window.innerHeight + 1;
      };
      const clickable = (el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === el || el.contains(hit);
      };
      // If the dock itself scrolls on very tight viewports, verify controls after scrolling dock to bottom, then restore scrollTop = 0.
      const prevScroll = section.scrollTop;
      const optBox = section.querySelector('.question-dock-options');
      const optionBtns = [...optBox.querySelectorAll('button')];
      const optionsOk = optionBtns.length === 3 && optionBtns.every((btn) => {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return insideDock(btn) && clickable(btn);
      });
      optBox.scrollLeft = 0;

      const img = section.querySelector('[aria-label="Answer images"] img');
      const inputEl = section.querySelector('input[aria-label="Your answer"]');
      const submitBtn = section.querySelector('form button[type="submit"], form button:not([type])');
      img?.scrollIntoView({ block: 'nearest' });
      const imgOk = !!img && insideDock(img);
      inputEl.scrollIntoView({ block: 'nearest' });
      const inputOk = insideDock(inputEl) && clickable(inputEl);
      submitBtn.scrollIntoView({ block: 'nearest' });
      const submitOk = insideDock(submitBtn) && clickable(submitBtn);
      section.scrollTop = prevScroll;

      const mainComposer = document.querySelector('textarea[aria-label="Message the team"]');
      const composerVisible = !!mainComposer && mainComposer.getBoundingClientRect().height > 0;
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        optionsOk, imgOk, inputOk, submitOk, composerVisible,
      };
    });
    expect(controls.overflow, `${label}: no page overflow`).toBe(false);
    expect(controls.optionsOk, `${label}: all 3 options visible and clickable inside dock`).toBe(true);
    expect(controls.imgOk, `${label}: attached image inside dock`).toBe(true);
    expect(controls.inputOk, `${label}: answer input inside dock and clickable`).toBe(true);
    expect(controls.submitOk, `${label}: Answer button inside dock and clickable`).toBe(true);

    // At height <= 500, composer is hidden while dock is expanded, and restored with draft + image on collapse.
    if (height <= 500) {
      expect(controls.composerVisible, `${label}: lower composer hidden while dock expanded`).toBe(false);
      await dock.getByRole('button', { name: 'Collapse questions', exact: true }).click();
      await expect(composer).toBeVisible();
      await expect(composer).toHaveValue('Saved composer draft');
      await expect(page.getByLabel('Attached images', { exact: true }).getByRole('img', { name: 'composer.png' })).toBeVisible();
      await dock.getByRole('button', { name: 'Expand questions', exact: true }).click();
      await expect(dock.getByLabel('Your answer', { exact: true })).toBeVisible();
    }

    // Scroll Q1 to the bottom, then manually switch to Q2 via keyboard -> Q2 starts at top and pager keeps keyboard focus.
    await dock.evaluate((section) => {
      const body = section.querySelector('[aria-label="Question text"]');
      body.scrollTop = body.scrollHeight;
      section.scrollTop = section.scrollHeight;
    });
    const nextBtn = dock.getByRole('button', { name: 'Next question', exact: true });
    await nextBtn.focus();
    await page.keyboard.press('Enter');
    await expect(dock).toContainText('2 of 2');
    await assertFirstParagraphVisible(`Second-r${r} 1:`, `${label} Q2 after manual switch`);
    const pagerFocused = await dock.evaluate((section) => {
      const prev = section.querySelector('button[aria-label="Previous question"]');
      const next = section.querySelector('button[aria-label="Next question"]');
      return document.activeElement === prev || document.activeElement === next;
    });
    expect(pagerFocused, `${label}: pager button keeps keyboard focus after switching`).toBe(true);

    // Switch back to Q1 via keyboard, scroll Q1 to the bottom, submit Q1 -> auto-advance to Q2 starts at top.
    await page.keyboard.press('Enter');
    await expect(dock).toContainText('1 of 2');
    await assertFirstParagraphVisible(`First-r${r} 1:`, `${label} Q1 after switching back`);
    await dock.evaluate((section) => {
      const body = section.querySelector('[aria-label="Question text"]');
      body.scrollTop = body.scrollHeight;
      section.scrollTop = section.scrollHeight;
    });
    await dock.getByRole('button', { name: 'Answer', exact: true }).click();
    await expect(dock).toContainText(`Second-r${r} 1:`);
    await assertFirstParagraphVisible(`Second-r${r} 1:`, `${label} Q2 after submit auto-advance`);

    // Answer Q2 to clear the dock before the next viewport round.
    await dock.getByRole('button', { name: 'Web preview only', exact: true }).click();
    await expect(dock).toHaveCount(0);
  }
});

test('short-viewport View in chat collapses dock, scrolls and highlights original message, and focuses expand button', async ({ page, gate }) => {
  const longText = (prefix) => Array.from({ length: 14 }, (_, i) =>
    `${prefix} ${i + 1}: verify short-viewport View in chat reveals the original question message.`
  ).join('\n\n');
  let q = 0;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('Ask short view') && q === 0) {
      q = 1;
      return { say: `Question ${q}`, actions: [{ type: 'ask_user', text: longText(`JumpQ${q}`), options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Noted.', actions: [{ type: 'finish' }] };
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Short view', goal: 'Short viewport checks',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  // Seed enough messages above and below the question so scrolling is genuinely required.
  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask short view' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);
  for (let i = 1; i <= 14; i++) {
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Later filler ${i}` } })).status()).toBe(201);
  }
  await expect.poll(async () => (await (await page.request.get(url)).json()).messages.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(28);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Short view/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(dock).toBeVisible();

  for (const [width, height] of [[768, 390], [844, 390]]) {
    await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    await page.setViewportSize({ width, height });
    const expandBtn = dock.getByRole('button', { name: 'Expand questions', exact: true });
    if (await expandBtn.count()) await expandBtn.click();
    await expect(dock.getByRole('button', { name: 'View question in chat', exact: true })).toBeVisible();

    await dock.getByRole('button', { name: 'View question in chat', exact: true }).click();
    await expect(expandBtn).toBeVisible();
    expect(await expandBtn.evaluate((el) => document.activeElement === el), `${width}x${height}: focus moves to Expand button`).toBe(true);

    const row = log.locator('article[data-kind="question"]').filter({ hasText: 'JumpQ1 1:' }).first();
    await expect(row.locator(':scope > .bg-muted\\/70'), `${width}x${height}: original question highlighted`).toHaveCount(1);
    const visibleInScroller = await row.evaluate((article) => {
      const scroller = article.closest('[class*="overflow-y-auto"]');
      const s = scroller.getBoundingClientRect();
      const r = article.getBoundingClientRect();
      return { scrollerH: s.height, inView: s.height > 80 && r.bottom > s.top + 10 && r.top < s.bottom - 10 };
    });
    expect(visibleInScroller.inView, `${width}x${height}: original question scrolled into visible chat area`).toBe(true);

    // Clicking in-chat Answer button re-expands the dock and focuses the answer input.
    await row.getByRole('button', { name: 'Answer', exact: true }).click();
    const answerInput = dock.getByLabel('Your answer', { exact: true });
    await expect(answerInput).toBeVisible();
    expect(await answerInput.evaluate((el) => document.activeElement === el), `${width}x${height}: in-chat Answer focuses dock input`).toBe(true);
  }
});

test('short-viewport typing or IME composing in team composer stays collapsed when new questions arrive or change', async ({ page, gate }) => {
  const longText = (prefix) => Array.from({ length: 14 }, (_, i) =>
    `${prefix} ${i + 1}: check short-viewport composer protection while typing.`
  ).join('\n\n');
  const seenTriggers = new Set();
  let seq = 0;
  script(gate.native, (member, prompt) => {
    const match = /Trigger Q (\S+)/.exec(prompt);
    if (member === 'lead' && match && !seenTriggers.has(match[1])) {
      seenTriggers.add(match[1]);
      seq += 1;
      return { say: `Asked ${seq}`, actions: [{ type: 'ask_user', text: longText(`TypingQ${seq}`), options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Ok.', actions: [{ type: 'finish' }] };
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Short typing', goal: 'Preserve composer typing',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Short typing/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const composer = page.getByRole('textbox', { name: 'Message the team' });

  for (const [width, height] of [[768, 390], [844, 390]]) {
    await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    await page.setViewportSize({ width, height });

    // Start typing in the composer before a question arrives -> dock must stay collapsed on arrival.
    await composer.focus();
    await composer.fill(`Drafting ${width}x${height}`);
    const beforeCount = (await (await page.request.get(url)).json()).questions.length;
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Trigger Q ${width}a` } })).status()).toBe(201);
    await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(beforeCount + 1);

    const expandBtn = dock.getByRole('button', { name: 'Expand questions', exact: true });
    await expect(expandBtn, `${width}x${height}: stays collapsed on first arrival while typing`).toBeVisible();
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue(`Drafting ${width}x${height}`);
    expect(await composer.evaluate((el) => document.activeElement === el), `${width}x${height}: composer keeps focus`).toBe(true);

    // While IME is composing in the composer, a second question arrives -> stays collapsed and updates count.
    await composer.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' })));
    expect((await page.request.post(url + '/messages', { headers, data: { text: `Trigger Q ${width}b` } })).status()).toBe(201);
    await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(beforeCount + 2);
    await expect(expandBtn, `${width}x${height}: stays collapsed during IME composition`).toBeVisible();
    await expect(expandBtn).toContainText(`${beforeCount + 2} questions`);
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue(`Drafting ${width}x${height}`);

    // Answering the active question elsewhere updates the collapsed preview without expanding or stealing focus.
    const openQs = (await (await page.request.get(url)).json()).questions;
    expect((await page.request.post(`${url}/messages/${openQs[0].id}/answer`, { headers, data: { text: 'Web preview only' } })).status()).toBe(204);
    await expect(expandBtn, `${width}x${height}: preview updates to next question while staying collapsed`).toContainText(`TypingQ${seq}`);
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue(`Drafting ${width}x${height}`);
    await composer.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' })));

    // Explicitly clicking Expand opens the dock normally.
    await expandBtn.click();
    await expect(dock.getByLabel('Your answer', { exact: true })).toBeVisible();
    await dock.getByRole('button', { name: 'Web preview only', exact: true }).click();
    await expect(dock).toHaveCount(0);
  }
});

test('short-viewport paste, drop, and member mention handle hidden team composer cleanly', async ({ page, gate, browserName }) => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGP8z8DAwMDAxEAIAgAHzgEBBf7HrgAAAABJRU5ErkJggg==',
    'base64',
  );
  const longText = (prefix) => Array.from({ length: 14 }, (_, i) =>
    `${prefix} ${i + 1}: verify paste, drop, and mention when the team composer is hidden.`
  ).join('\n\n');
  const seenMedia = new Set();
  let seq = 0;
  script(gate.native, (member, prompt) => {
    const match = /Need media (\d+)/.exec(prompt);
    if (member === 'lead' && match && !seenMedia.has(match[1])) {
      seenMedia.add(match[1]);
      seq += 1;
      return { say: `Media ${seq}`, actions: [{ type: 'ask_user', text: longText(`MediaQ${seq}`), options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Ok.', actions: [{ type: 'finish' }] };
  });

  if (browserName === 'chromium') {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: gate.origin });
  }

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Short media', goal: 'Paste drop mention',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Short media/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const composer = page.getByRole('textbox', { name: 'Message the team' });

  for (const [width, height] of [[768, 390], [844, 390]]) {
    await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    await page.setViewportSize({ width, height });

    expect((await page.request.post(url + '/messages', { headers, data: { text: `Need media ${width}` } })).status()).toBe(201);
    await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);
    await expect(dock).toBeVisible();
    await expect(composer).toBeHidden();

    // Focus the question body (NOT the answer input), then paste an image.
    const questionBody = dock.getByRole('region', { name: 'Question text' });
    await questionBody.focus();
    if (browserName === 'chromium') {
      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(0, 0, 16, 16);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      });
      await page.keyboard.press('Control+v');
    } else {
      await questionBody.evaluate((target, bytes) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(bytes)], 'pasted.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
        target.dispatchEvent(event);
      }, [...pngBytes]);
    }
    const answerImages = dock.getByLabel('Answer images', { exact: true });
    await expect(answerImages.locator('img'), `${width}x${height}: pasted image attaches to active question`).toHaveCount(1);
    const answerInput = dock.getByLabel('Your answer', { exact: true });
    expect(await answerInput.evaluate((el) => document.activeElement === el), `${width}x${height}: paste focuses answer input, not hidden composer`).toBe(true);

    // Drag and drop an image onto the question body (outside QuestionCard's form) -> attaches to active question too.
    await questionBody.evaluate((target, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], 'dropped.png', { type: 'image/png' }));
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, [...pngBytes]);
    await expect(answerImages.locator('img'), `${width}x${height}: dropped image attaches to active question`).toHaveCount(2);

    // Mentioning a member from the toolbar while composer is hidden collapses the dock, inserts @dev, and focuses composer.
    await (await openMember(page, 'dev')).getByRole('button', { name: 'Mention', exact: true }).click();
    await expect(dock.getByRole('button', { name: 'Expand questions', exact: true }), `${width}x${height}: Mention collapses dock`).toBeVisible();
    await expect(composer, `${width}x${height}: Mention reveals composer`).toBeVisible();
    await expect(composer).toHaveValue('@dev ');
    expect(await composer.evaluate((el) => document.activeElement === el), `${width}x${height}: Mention focuses composer`).toBe(true);
    // Neither pasted nor dropped image leaked into the team composer draft.
    await expect(page.getByLabel('Attached images', { exact: true })).toHaveCount(0);

    // Now that the composer IS visible, pasting goes to the team composer as before.
    await composer.fill('');
    await composer.blur();
    if (browserName === 'chromium') {
      await page.keyboard.press('Control+v');
    } else {
      await page.evaluate((bytes) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(bytes)], 'team-paste.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
        document.body.dispatchEvent(event);
      }, [...pngBytes]);
    }
    await expect(page.getByLabel('Attached images', { exact: true }).locator('img'), `${width}x${height}: paste goes to team composer when visible`).toHaveCount(1);
    expect(await composer.evaluate((el) => document.activeElement === el), `${width}x${height}: paste focuses visible team composer`).toBe(true);
    await page.getByLabel('Attached images', { exact: true }).locator('button').first().click();

    // Re-expand and answer to clear the dock for the next viewport.
    await dock.getByRole('button', { name: 'Expand questions', exact: true }).click();
    await dock.getByRole('button', { name: 'Web preview only', exact: true }).click();
    await expect(dock).toHaveCount(0);
  }
});

test('shrinking viewport height past 500px while typing or IME composing never hides composer or loses focus', async ({ page, gate, browserName }) => {
  const longText = Array.from({ length: 14 }, (_, i) =>
    `ResizeCheck ${i + 1}: keep typing uninterrupted when window height crosses 500px.`
  ).join('\n\n');
  let asked = false;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('Open dock for resize') && !asked) {
      asked = true;
      return { say: 'Need answer.', actions: [{ type: 'ask_user', text: longText, options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Ok.', actions: [{ type: 'finish' }] };
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Resize typing', goal: 'Preserve active typing on resize',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Open dock for resize' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Resize typing/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const composer = page.getByRole('textbox', { name: 'Message the team' });
  await expect(dock).toBeVisible();

  const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : null;

  for (const width of [768, 844]) {
    await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    await page.setViewportSize({ width, height: 700 });
    const expandBtn = dock.getByRole('button', { name: 'Expand questions', exact: true });
    if (await expandBtn.count()) await expandBtn.click();
    await expect(dock.getByRole('button', { name: 'Collapse questions', exact: true })).toBeVisible();
    await expect(composer).toBeVisible();

    await composer.fill('');
    await composer.focus();
    await composer.evaluate((el) => {
      el.__blurCount = 0;
      el.__compEndCount = 0;
      el.__onBlur = () => { el.__blurCount += 1; };
      el.__onCompEnd = () => { el.__compEndCount += 1; };
      el.addEventListener('blur', el.__onBlur);
      el.addEventListener('compositionend', el.__onCompEnd);
    });

    // Type continuously across a height drop from 700px to 390px.
    await page.keyboard.type('hello ');
    await page.setViewportSize({ width, height: 390 });
    await page.keyboard.type('world');

    await expect(expandBtn, `${width}x390: dock collapses to protect active typing`).toBeVisible();
    await expect(composer, `${width}x390: composer stays visible`).toBeVisible();
    await expect(composer, `${width}x390: no typed character lost`).toHaveValue('hello world');
    const state = await composer.evaluate((el) => ({
      focused: document.activeElement === el,
      blurs: el.__blurCount,
    }));
    expect(state.focused, `${width}x390: composer keeps focus`).toBe(true);
    expect(state.blurs, `${width}x390: composer never blurred even for a single frame`).toBe(0);

    // On Chromium, verify real IME composition via CDP is not interrupted when shrinking from 700px to 390px.
    if (cdp) {
      await page.setViewportSize({ width, height: 700 });
      await expandBtn.click();
      await expect(dock.getByRole('button', { name: 'Collapse questions', exact: true })).toBeVisible();
      await composer.fill('');
      await composer.focus();
      await composer.evaluate((el) => { el.__blurCount = 0; el.__compEndCount = 0; });

      await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
      await page.setViewportSize({ width, height: 390 });
      await expect(expandBtn, `${width}x390 IME: dock collapses during composition`).toBeVisible();
      const mid = await composer.evaluate((el) => ({
        focused: document.activeElement === el,
        blurs: el.__blurCount,
        compEnds: el.__compEndCount,
      }));
      expect(mid.focused, `${width}x390 IME: focus kept during composition`).toBe(true);
      expect(mid.blurs, `${width}x390 IME: zero blurs during composition`).toBe(0);
      expect(mid.compEnds, `${width}x390 IME: composition not prematurely ended`).toBe(0);

      await cdp.send('Input.insertText', { text: '中文' });
      await expect(composer, `${width}x390 IME: committed text intact`).toHaveValue('中文');
    }

    await composer.evaluate((el) => {
      el.removeEventListener('blur', el.__onBlur);
      el.removeEventListener('compositionend', el.__onCompEnd);
    });
  }
});

test('clicking @member inside question dock body inserts mention and focuses composer on 844x390 and 1440x900', async ({ page, gate }) => {
  const questionWithMention = 'Please check with @dev before we ship this change.\n\n' +
    Array.from({ length: 12 }, (_, i) => `Detail ${i + 1}: confirm rollout notes.`).join('\n\n');
  let asked = false;
  script(gate.native, (member, prompt) => {
    if (member === 'lead' && prompt.includes('Ask mention question') && !asked) {
      asked = true;
      return { say: 'Check mention.', actions: [{ type: 'ask_user', text: questionWithMention, options: ['Web preview only', 'Web + iOS OTA', 'Hold for sidebar'] }] };
    }
    return { say: 'Ok.', actions: [{ type: 'finish' }] };
  });

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Dock mention', goal: 'Mention from dock body',
      members: [
        { handle: 'lead', role: 'lead', duty: '', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: '', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const url = `${gate.origin}/api/teams/${id}`;

  expect((await page.request.post(url + '/messages', { headers, data: { text: 'Ask mention question' } })).status()).toBe(201);
  await expect.poll(async () => (await (await page.request.get(url)).json()).questions.length).toBe(1);

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Dock mention/ }).click();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  const composer = page.getByRole('textbox', { name: 'Message the team' });
  await expect(dock).toBeVisible();

  for (const [width, height] of [[844, 390], [1440, 900]]) {
    await page.evaluate(() => localStorage.setItem('gate-sidebar-open', 'true'));
    await page.setViewportSize({ width, height });
    const expandBtn = dock.getByRole('button', { name: 'Expand questions', exact: true });
    if (await expandBtn.count()) await expandBtn.click();
    await expect(dock.getByRole('button', { name: 'Collapse questions', exact: true })).toBeVisible();

    if (height > 500) {
      await composer.fill('');
      await composer.blur();
    } else {
      await expect(composer).toBeHidden();
    }

    const questionBody = dock.getByRole('region', { name: 'Question text' });
    await questionBody.locator('[data-mention="dev"]').first().click();

    if (height <= 500) {
      await expect(expandBtn, `${width}x${height}: clicking @dev collapses dock`).toBeVisible();
    } else {
      await expect(dock.getByRole('button', { name: 'Collapse questions', exact: true }), `${width}x${height}: dock stays expanded when composer already visible`).toBeVisible();
    }
    await expect(composer, `${width}x${height}: composer visible`).toBeVisible();
    await expect(composer, `${width}x${height}: @dev inserted`).toHaveValue('@dev ');
    expect(await composer.evaluate((el) => document.activeElement === el && el.selectionStart === el.value.length), `${width}x${height}: composer focused at end`).toBe(true);
    await composer.fill('');
    await composer.blur();
  }
});

test('user messages reply immediately while three workers run and show live waiting reasons when a member is busy or paused', async ({ page, gate }) => {
  let holdLead = false;
  let releaseLead = () => {};
  const releaseWorkers = [];
  const threads = new Map();
  const original = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    const thread = threads.get(params?.threadId);
    if (method === 'thread/start') {
      const created = { id: `qr-${threads.size + 1}`, name: '', cwd: params.cwd, updatedAt: 1700000000, status: { type: 'idle' }, canAcceptDirectInput: true };
      threads.set(created.id, { thread: created, items: [], turns: [] });
      return { thread: created };
    }
    if (!thread) return original(method, params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: thread.thread };
    if (method === 'thread/items/list') return { data: [...thread.items].reverse().map(item => ({ item })), nextCursor: null };
    if (method === 'thread/turns/list') return { data: thread.turns.slice(-1), nextCursor: null };
    if (method === 'thread/name/set') { thread.thread.name = params.name; return {}; }
    if (method !== 'turn/start') throw new Error('Unexpected RPC: ' + method);
    const prompt = params.input.find(({ type }) => type === 'text').text;
    thread.member = /You are @(\S+),/.exec(prompt)?.[1] ?? thread.member;
    const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (thread.member === 'lead' && prompt.includes('Kick off three workers')) {
      const turn = { id: turnId, status: 'completed' };
      thread.turns.push(turn);
      const block = {
        say: 'Starting three workers.',
        actions: [
          { type: 'plan', title: 'Three workers', understanding: 'Run three items in parallel' },
          { type: 'assign', key: 'w1', to: 'dev1', title: 'Work 1', files: false, review: false },
          { type: 'assign', key: 'w2', to: 'dev2', title: 'Work 2', files: false, review: false },
          { type: 'assign', key: 'w3', to: 'dev3', title: 'Work 3', files: false, review: false },
        ],
      };
      thread.items.push(
        { id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
        { id: `a-${turnId}`, type: 'agentMessage', text: '```gate-team\n' + JSON.stringify(block) + '\n```' },
      );
      return { turn };
    }
    if (thread.member.startsWith('dev')) {
      const turn = { id: turnId, status: 'inProgress' };
      thread.thread.status = { type: 'active' };
      thread.turns.push(turn);
      thread.items.push({ id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] });
      releaseWorkers.push(() => {
        thread.thread.status = { type: 'idle' };
        turn.status = 'completed';
        thread.items.push({ id: `a-${turnId}`, type: 'agentMessage', text: '```gate-team\n{"say":"Done","actions":[{"type":"done","evidence":["ok"]}]}\n```' });
      });
      return { turn };
    }
    if (thread.member === 'lead' && holdLead) {
      holdLead = false;
      const turn = { id: turnId, status: 'inProgress' };
      thread.thread.status = { type: 'active' };
      thread.turns.push(turn);
      thread.items.push({ id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] });
      releaseLead = () => {
        thread.thread.status = { type: 'idle' };
        turn.status = 'completed';
        thread.items.push({ id: `a-${turnId}`, type: 'agentMessage', text: '```gate-team\n{"say":"Finished long lead turn.","actions":[{"type":"finish"}]}\n```' });
      };
      return { turn };
    }
    const turn = { id: turnId, status: 'completed' };
    thread.turns.push(turn);
    const replyText = prompt.includes('Ping while workers busy') ? 'Lead replied immediately.' : 'Handled follow-up.';
    thread.items.push(
      { id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: prompt }] },
      { id: `a-${turnId}`, type: 'agentMessage', text: '```gate-team\n' + JSON.stringify({ say: replyText, actions: [{ type: 'finish' }] }) + '\n```' },
    );
    return { turn };
  };

  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Fast reply', goal: 'Respond fast',
      members: [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'W1', serverId, cwd: '/repo1' },
        { handle: 'dev2', role: 'developer', duty: 'W2', serverId, cwd: '/repo2' },
        { handle: 'dev3', role: 'developer', duty: 'W3', serverId, cwd: '/repo3' },
        { handle: 'helper', role: 'developer', duty: 'Helper', serverId, cwd: '/repo4' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const detail = await (await page.request.get(`${gate.origin}/api/teams/${id}`)).json();
  const helper = detail.members.find(({ handle }) => handle === 'helper');

  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Fast reply/ }).click();
  const input = page.getByRole('textbox', { name: 'Message the team' });
  const sendBtn = page.getByRole('button', { name: /^Send to/ });
  const log = page.getByRole('log', { name: 'Group messages' });

  await input.fill('Kick off three workers');
  await sendBtn.click();
  const working = page.getByRole('list', { name: 'Working now' });
  await expect(working.getByText(/dev1 is working/)).toBeVisible();
  await expect(working.getByText(/dev2 is working/)).toBeVisible();
  await expect(working.getByText(/dev3 is working/)).toBeVisible();

  // While all 3 workers are busy, a user message to the idle lead starts and replies immediately.
  await input.fill('Ping while workers busy');
  await sendBtn.click();
  await expect(log.getByText('Lead replied immediately.', { exact: true })).toBeVisible();

  // When the lead IS busy finishing a turn, subsequent user messages immediately display waiting reasons in Working now.
  holdLead = true;
  await input.fill('Long lead task');
  await sendBtn.click();
  await expect(working.getByText(/lead is working/)).toBeVisible();
  await input.fill('First waiting message');
  await sendBtn.click();
  await expect(working.getByText('lead is finishing #3 and will read your message next', { exact: false })).toBeVisible();
  await input.fill('Second waiting message');
  await sendBtn.click();
  await expect(working.getByText('lead is finishing #3 (1 message ahead)', { exact: false })).toBeVisible();

  // A follow-up on the task that the lead works on waits too. Its details are not about the turn that runs.
  let reads = 0;
  page.on('request', (request) => { if (request.url().endsWith('/progress')) reads++; });
  await chooseTask(page, 3);
  await input.fill('Follow-up on the same task');
  await sendBtn.click();
  await expect(working.getByRole('listitem')).toHaveCount(2);
  const members = page.getByRole('complementary', { name: 'Members' }).or(page.getByRole('dialog', { name: 'Members' }));
  await working.getByRole('button', { name: /^lead is finishing #3/ }).click();
  await expect(members.getByRole('group', { name: 'lead' })).toContainText('Up next');
  await page.waitForTimeout(600);
  await expect(members.getByRole('group', { name: 'Progress' })).toHaveCount(0);
  expect(reads).toBe(0);
  await page.keyboard.press('Escape');
  await working.getByRole('button', { name: /^lead is working/ }).click();
  await expect(members.getByRole('group', { name: 'Progress' })).toContainText(/Just started|Working for/);
  await page.keyboard.press('Escape');
  await chooseTask(page);

  // Pausing helper and messaging @helper immediately displays the paused note.
  expect((await page.request.put(`${gate.origin}/api/teams/${id}/members/${helper.id}`, { headers, data: { paused: true } })).status()).toBe(204);
  await input.fill('@helper Quick check');
  await sendBtn.click();
  await expect(working.getByText('helper is paused and will read your message once resumed', { exact: false })).toBeVisible();

  // Release held turns cleanly.
  releaseLead();
  for (const done of releaseWorkers) done();
  await expect(log.getByText('Finished long lead turn.', { exact: true })).toBeVisible();
});

test('team list skips idle polling when empty and recovers after transient 503 on initial load or first-team creation', async ({ page, gate }) => {
  test.setTimeout(120_000);
  const serverId = gate.serverUrl.split('/').at(-1);
  const headers = { Origin: gate.origin };

  // 1. Confirmed empty list does not poll periodically, and a 503 on the WS-triggered refresh recovers automatically.
  let calls = 0;
  let failNext = 0;
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path === '/teams') {
      calls++;
      if (failNext > 0) {
        failNext--;
        res.status(503).json({ error: 'Temporary outage' });
        return;
      }
    }
    next();
  };

  await gate.open(page);
  await expect(page.getByRole('button', { name: 'Set up your first team', exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  const settled = calls;
  await page.waitForTimeout(16_000);
  expect(calls).toBe(settled);

  // Create the first team while its WS-triggered GET /api/teams fails with 503.
  failNext = 1;
  const created = await page.request.post(`${gate.origin}/api/teams`, {
    headers,
    data: {
      name: 'Recovered Team',
      goal: 'Ship safely',
      members: [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: 'Build', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status()).toBe(201);
  await expect.poll(() => failNext, { timeout: 5_000 }).toBe(0);
  await expect(page.getByRole('button', { name: 'Set up your first team', exact: true })).toBeVisible();
  // Without another WS event, the stale-list retry recovers automatically.
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Recovered Team/ })).toBeVisible({ timeout: 22_000 });

  // 2. Two initial 503s on reload also recover automatically without an extra WS event.
  failNext = 2;
  await page.reload();
  await expect.poll(() => failNext, { timeout: 5_000 }).toBe(0);
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Recovered Team/ })).toBeVisible({ timeout: 22_000 });

  // 3. Initial 503 followed by 404 (older Gate without teams) clears retry state and stops polling.
  let mode = '503-then-404';
  let legacyCalls = 0;
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path === '/teams') {
      legacyCalls++;
      if (mode === '503-then-404') {
        mode = '404';
        res.status(503).json({ error: 'Temporary outage' });
        return;
      }
      res.status(404).json({ error: 'Not found' });
      return;
    }
    next();
  };
  await page.reload();
  await expect.poll(() => legacyCalls, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(800);
  const after404 = legacyCalls;
  await page.waitForTimeout(16_000);
  expect(legacyCalls).toBe(after404);
});
