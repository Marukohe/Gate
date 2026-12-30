import { expect } from 'playwright/test';
import { test } from './gate.mjs';

async function send(page, text, button = 'Send message') {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: button, exact: true }).click();
}

test('unauthenticated reads and writes cannot reach a session', async ({ page, gate }) => {
  const input = gate.sessionUrl + '/input';
  expect((await page.request.get(gate.sessionUrl)).status()).toBe(401);
  expect((await page.request.post(input, { data: { text: 'Blocked' } })).status()).toBe(401);
  expect(gate.native.calls.map(call => call.method)).not.toContain('thread/resume');
  await gate.open(page);
  const monitor = await page.request.get(gate.origin + '/api/monitor');
  expect(monitor.ok()).toBe(true);
  expect(await monitor.text()).not.toContain('test-password');
  expect(gate.native.writes).toEqual([]);
});

test('continue an existing thread, stream its reply, steer and stop the same turn', async ({ page, gate }) => {
  await gate.open(page);
  const { native } = gate;
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  expect(native.writes).toEqual([]);
  await send(page, 'Start review');
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'reply', type: 'agentMessage', text: 'Review' },
  } });
  native.peer.emit('event', { method: 'item/agentMessage/delta', params: {
    threadId: 'native', itemId: 'reply', delta: ' in progress',
  } });
  await expect(page.getByText('Review in progress', { exact: true })).toBeVisible();
  await send(page, 'Include tests', 'Send update');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: 'Stop current turn' }).click();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  expect(native.writes).toEqual([
    { method: 'turn/start', params: { threadId: 'native', input: [{ type: 'text', text: 'Start review' }] } },
    { method: 'turn/steer', params: { threadId: 'native', expectedTurnId: 'active-turn',
      input: [{ type: 'text', text: 'Include tests' }] } },
    { method: 'turn/interrupt', params: { threadId: 'native', turnId: 'active-turn' } },
  ]);
  expect(native.calls.filter(call => call.method === 'thread/resume')).toHaveLength(1);
});

test('show a sent message before acknowledgement and reconcile a late echo in simple mode', async ({ page, gate }) => {
  await gate.open(page);
  await page.request.put(gate.origin + '/api/preferences/simple-mode', { data: { enabled: true } });
  await page.reload();
  await expect(page.getByText('Existing history')).toBeVisible();
  await expect(page.locator('[data-simple-mode="true"]')).toBeVisible();
  const { native } = gate;
  const messages = page.locator('[data-speaker]');
  const echo = id => native.peer.emit('event', { method: 'item/completed', params: {
    threadId: 'native', item: { id, type: 'userMessage', content: [{ type: 'text', text: 'Continue' }] },
  } });
  let release;
  native.startAcknowledgement = new Promise(resolve => { release = resolve; });
  try {
    await send(page, 'Continue');
    await expect.poll(() => native.writes.length).toBe(1);
    native.peer.emit('event', { method: 'turn/started', params: { threadId: 'native', turn: native.turns[0] } });
    await expect(page.getByLabel('AI is working')).toBeVisible();
    await expect(messages).toHaveText(['Existing history', 'Continue']);
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  } finally { release(); }
  await expect(page.getByLabel('Message', { exact: true })).toBeEnabled();
  native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'reply', type: 'agentMessage', text: 'Running checks' },
  } });
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks']);
  echo('first');
  await expect(page.locator('[data-message-id="first"]')).toBeVisible();
  await send(page, 'Continue', 'Send update');
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks', 'Continue']);
  await send(page, 'Continue', 'Send update');
  echo('first');
  echo('second');
  await expect(page.locator('[data-message-id="second"]')).toBeVisible();
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks', 'Continue', 'Continue']);
  echo('third');
  await expect(page.locator('[data-message-id="third"]')).toBeVisible();
  await expect(messages).toHaveCount(5);
  expect(native.writes.map(call => call.method)).toEqual(['turn/start', 'turn/steer', 'turn/steer']);
});

test('reconnect after a lost acknowledgement without replaying the message', async ({ page, gate }) => {
  await gate.open(page);
  gate.native.disconnectOnStart = true;
  await send(page, 'Send once');
  await expect(page.getByText('Lost acknowledgement', { exact: false })).toBeVisible();
  await expect(page.locator('[data-speaker="user"]')).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Send once');
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.calls.filter(call => call.method === 'thread/resume')).toHaveLength(2);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.writes.map(call => call.method)).toEqual(['turn/start']);
});

test('Codex auto-approves permission requests and arbitrates interactive questions across two browsers', async ({ page, other, gate }) => {
  await Promise.all([gate.open(page), gate.open(other)]);
  await expect.poll(() => gate.sockets.clients.size).toBe(2);
  const { native } = gate;
  native.peer.emit('event', { id: 42, method: 'item/commandExecution/requestApproval', params: {
    threadId: 'native', turnId: 'active-turn', command: 'git status', availableDecisions: ['accept', 'decline'],
  } });
  await expect.poll(() => native.replies).toEqual([{ id: 42, result: { decision: 'accept' } }]);
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeHidden();

  native.peer.emit('event', { id: 43, method: 'item/tool/requestUserInput', params: {
    threadId: 'native', turnId: 'active-turn', questions: [{ id: 'env', question: 'Deploy target?', options: [{ label: 'staging' }, { label: 'prod' }] }],
  } });
  const submitOne = page.getByRole('button', { name: 'Send', exact: true });
  const submitTwo = other.getByRole('button', { name: 'Send', exact: true });
  await expect(submitOne).toBeVisible();
  await expect(submitTwo).toBeVisible();
  await page.getByLabel('Deploy target?').fill('staging');
  await submitOne.click();
  await expect.poll(() => native.replies).toEqual([
    { id: 42, result: { decision: 'accept' } },
    { id: 43, result: { answers: { env: { answers: ['staging'] } } } },
  ]);
  native.peer.emit('event', { method: 'serverRequest/resolved', params: { threadId: 'native', requestId: 43 } });
  await expect(submitTwo).toBeHidden();
  await expect(submitOne).toBeHidden();
  const stale = await other.request.post(gate.sessionUrl + '/requests/43', { data: { answers: { env: 'prod' } } });
  expect(stale.status()).toBe(400);
  expect(native.replies).toHaveLength(2);
  expect(native.writes).toEqual([]);
});

test('suppress session HTTP refreshes while hidden and revalidate on return', async ({ page, gate }) => {
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  // Wait for initial connected revalidation to settle before tracking hidden requests.
  await page.waitForTimeout(250);

  const hiddenSessionReads = [];
  let hidden = false;
  page.on('request', (req) => {
    if (hidden && req.url() === gate.sessionUrl) hiddenSessionReads.push(req.url());
  });

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  hidden = true;

  gate.native.peer.emit('event', { method: 'turn/started', params: { threadId: 'native', turn: { id: 'bg-turn', status: 'inProgress', items: [] } } });
  gate.native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'bg-reply', type: 'agentMessage', text: 'Updated' },
  } });
  gate.native.peer.emit('event', { method: 'item/agentMessage/delta', params: {
    threadId: 'native', itemId: 'bg-reply', delta: ' while hidden',
  } });
  gate.native.peer.emit('event', { method: 'turn/completed', params: { threadId: 'native', turn: { id: 'bg-turn', status: 'completed', items: [] } } });
  await page.waitForTimeout(400);
  expect(hiddenSessionReads).toEqual([]);

  hidden = false;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByText('Updated while hidden', { exact: true })).toBeVisible();
});

test('apply complete server reply after queued hidden deltas while keeping delayed-response protection', async ({ page, gate }) => {
  let serverItemText = 'Existing history';
  let holdNextSessionRead = false;
  let releaseSessionRead;
  const origRequest = gate.native.request.bind(gate.native);
  gate.native.request = async (method, params) => {
    if (method === 'thread/items/list') {
      const snapshotText = serverItemText;
      if (holdNextSessionRead) {
        holdNextSessionRead = false;
        await new Promise((resolve) => { releaseSessionRead = resolve; });
      }
      return { data: [{ item: { id: 'previous', type: 'agentMessage', text: snapshotText } }], nextCursor: null };
    }
    return origRequest(method, params);
  };

  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  await expect(page.locator('[data-message-id="previous"]')).toHaveText('Existing history');
  await page.waitForTimeout(250);

  // 1) Hidden tab receives a partial delta, while server advances to the full reply.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  gate.native.peer.emit('event', { method: 'item/agentMessage/delta', params: {
    threadId: 'native', itemId: 'previous', delta: ' partial',
  } });
  serverItemText = 'Existing history partial plus missing tail';
  await page.waitForTimeout(200);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('[data-message-id="previous"]')).toHaveText('Existing history partial plus missing tail');

  // 2) Delayed HTTP response protection: a live delta arriving while an HTTP refresh is in flight
  // must not be overwritten when that older HTTP response resolves.
  holdNextSessionRead = true;
  serverItemText = 'Existing history partial plus missing tail (stale snapshot)';
  gate.native.peer.emit('event', { method: 'turn/started', params: {
    threadId: 'native', turn: { id: 'delay-turn', status: 'inProgress', items: [] },
  } });
  await expect.poll(() => typeof releaseSessionRead).toBe('function');

  gate.native.peer.emit('event', { method: 'item/agentMessage/delta', params: {
    threadId: 'native', itemId: 'previous', delta: ' + live update',
  } });
  await expect(page.locator('[data-message-id="previous"]')).toHaveText('Existing history partial plus missing tail + live update');

  releaseSessionRead();
  await page.waitForTimeout(250);
  await expect(page.locator('[data-message-id="previous"]')).toHaveText('Existing history partial plus missing tail + live update');
});

test('restore reading message and offset on an earlier history page after detail eviction at 390px', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const extraThreads = Array.from({ length: 9 }, (_, i) => ({
    id: `extra-${i + 1}`,
    name: `Extra session ${i + 1}`,
    cwd: '/repo',
    updatedAt: 1700000000 - (i + 1) * 10,
    status: { type: 'idle' },
    canAcceptDirectInput: true,
  }));
  // Codex returns thread/items/list in descending order; backend reverses each page to ascending.
  const newerPageDesc = Array.from({ length: 50 }, (_, i) => {
    const n = 100 - i;
    const text = n === 100
      ? 'Existing history'
      : `Message #${n}\n\nParagraph content for message ${n} to ensure clear vertical height.`;
    return { item: { id: `msg-${n}`, type: 'agentMessage', text } };
  });
  const olderPageDesc = Array.from({ length: 50 }, (_, i) => {
    const n = 50 - i;
    return { item: { id: `msg-${n}`, type: 'agentMessage', text: `Message #${n}\n\nParagraph content for message ${n} to ensure clear vertical height.` } };
  });

  const origRequest = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    if (method === 'thread/list') {
      const { model, reasoningEffort, ...summary } = gate.native.thread;
      return { data: [summary, ...extraThreads], nextCursor: null };
    }
    if (method === 'thread/read' || method === 'thread/resume') {
      const found = extraThreads.find((t) => t.id === params?.threadId);
      return { thread: found ?? gate.native.thread };
    }
    if (method === 'thread/items/list') {
      if (params?.threadId === 'native') {
        if (params?.cursor === 'older-page') return { data: olderPageDesc, nextCursor: null };
        return { data: newerPageDesc, nextCursor: 'older-page' };
      }
      return { data: [{ item: { id: `${params?.threadId}-m1`, type: 'agentMessage', text: `Content for ${params?.threadId}` } }], nextCursor: null };
    }
    return origRequest(method, params);
  };

  await gate.open(page);
  await expect(page.locator('[data-message-id="msg-100"]')).toBeVisible();
  await expect(page.locator('[data-message-id]')).toHaveCount(50);

  // Load the earlier page by scrolling to the top (triggers auto-load; click fallback if needed).
  await page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    vp.scrollTop = 0;
  });
  await expect(page.locator('[data-message-id="msg-1"]')).toBeAttached();
  await expect(page.locator('[data-message-id]')).toHaveCount(100);

  // Scroll to message #6 with a specific partial offset inside the viewport.
  const beforePos = await page.evaluate(async () => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    const target = vp.querySelector('[data-message-id="msg-6"]');
    const edge = vp.getBoundingClientRect().top;
    vp.scrollTop += target.getBoundingClientRect().top - edge + 18;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const newEdge = vp.getBoundingClientRect().top;
    const rect = target.getBoundingClientRect();
    return { scrollTop: Math.round(vp.scrollTop), offset: Math.round(rect.top - newEdge) };
  });
  expect(beforePos.offset).toBeLessThanOrEqual(-14);
  expect(beforePos.offset).toBeGreaterThanOrEqual(-22);

  // Use Global Search to switch through 9 other sessions so `native`'s detail is LRU-evicted.
  for (let i = 1; i <= 9; i++) {
    await page.getByRole('button', { name: 'Search Gate' }).click();
    const input = page.getByRole('combobox', { name: 'Search Gate' });
    await input.fill(`Extra session ${i}`);
    await page.getByRole('option', { name: new RegExp(`Extra session ${i}`) }).first().click();
    await expect(page.locator(`[data-message-id="extra-${i}-m1"]`)).toBeVisible();
  }

  // Return to `Review` (`native`) via Global Search and verify message #6 and its relative offset are restored.
  await page.getByRole('button', { name: 'Search Gate' }).click();
  const returnInput = page.getByRole('combobox', { name: 'Search Gate' });
  await returnInput.fill('Review');
  await page.getByRole('option', { name: /Review/ }).first().click();

  await expect(page.locator('[data-message-id]')).toHaveCount(100);
  await expect.poll(async () => page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    const target = vp?.querySelector('[data-message-id="msg-6"]');
    if (!vp || !target) return null;
    const edge = vp.getBoundingClientRect().top;
    const firstVisible = [...vp.querySelectorAll('[data-message-id]')].find((el) => el.getBoundingClientRect().bottom > edge);
    return {
      firstId: firstVisible?.getAttribute('data-message-id'),
      offset: Math.round(target.getBoundingClientRect().top - edge),
    };
  })).toEqual({ firstId: 'msg-6', offset: beforePos.offset });
});

test('resume interrupted anchor restore after switching away and cancel restore on send while older page is slow', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const extraThreads = Array.from({ length: 9 }, (_, i) => ({
    id: `extra-${i + 1}`,
    name: `Extra session ${i + 1}`,
    cwd: '/repo',
    updatedAt: 1700000000 - (i + 1) * 10,
    status: { type: 'idle' },
    canAcceptDirectInput: true,
  }));
  const newerPageDesc = Array.from({ length: 50 }, (_, i) => {
    const n = 100 - i;
    const text = n === 100
      ? 'Existing history'
      : `Message #${n}\n\nParagraph content for message ${n} to ensure clear vertical height.`;
    return { item: { id: `msg-${n}`, type: 'agentMessage', text } };
  });
  const olderPageDesc = Array.from({ length: 50 }, (_, i) => {
    const n = 50 - i;
    return { item: { id: `msg-${n}`, type: 'agentMessage', text: `Message #${n}\n\nParagraph content for message ${n} to ensure clear vertical height.` } };
  });

  let holdOlderPage = false;
  let releaseOlderPage;
  const origRequest = gate.native.request.bind(gate.native);
  gate.native.request = async (method, params) => {
    if (method === 'thread/list') {
      const { model, reasoningEffort, ...summary } = gate.native.thread;
      return { data: [summary, ...extraThreads], nextCursor: null };
    }
    if (method === 'thread/read' || method === 'thread/resume') {
      const found = extraThreads.find((t) => t.id === params?.threadId);
      return { thread: found ?? gate.native.thread };
    }
    if (method === 'thread/items/list') {
      if (params?.threadId === 'native') {
        if (params?.cursor === 'older-page') {
          if (holdOlderPage) {
            await new Promise((resolve) => { releaseOlderPage = resolve; });
          }
          return { data: olderPageDesc, nextCursor: null };
        }
        return { data: newerPageDesc, nextCursor: 'older-page' };
      }
      return { data: [{ item: { id: `${params?.threadId}-m1`, type: 'agentMessage', text: `Content for ${params?.threadId}` } }], nextCursor: null };
    }
    return origRequest(method, params);
  };

  async function searchOpen(query, optionPattern, waitSelector) {
    await page.getByRole('button', { name: 'Search Gate' }).click();
    const input = page.getByRole('combobox', { name: 'Search Gate' });
    await input.fill(query);
    await page.getByRole('option', { name: optionPattern }).first().click();
    if (waitSelector) await expect(page.locator(waitSelector)).toBeVisible();
  }

  await gate.open(page);
  await page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    vp.scrollTop = 0;
  });
  await expect(page.locator('[data-message-id]')).toHaveCount(100);

  // Scroll to msg-6 and record its viewport offset.
  const beforePos = await page.evaluate(async () => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    const target = vp.querySelector('[data-message-id="msg-6"]');
    const edge = vp.getBoundingClientRect().top;
    vp.scrollTop += target.getBoundingClientRect().top - edge + 18;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { offset: Math.round(target.getBoundingClientRect().top - vp.getBoundingClientRect().top) };
  });

  // Switch through 9 other sessions to evict `native`'s detail.
  for (let i = 1; i <= 9; i++) {
    await searchOpen(`Extra session ${i}`, new RegExp(`Extra session ${i}`), `[data-message-id="extra-${i}-m1"]`);
  }

  // Case A: Return while older-page is held -> switch away after latest 50 load -> release -> return.
  holdOlderPage = true;
  releaseOlderPage = undefined;
  await searchOpen('Review', /Review/);
  await expect(page.locator('[data-message-id]')).toHaveCount(50);
  await expect.poll(() => typeof releaseOlderPage).toBe('function');

  await searchOpen('Extra session 1', /Extra session 1/, '[data-message-id="extra-1-m1"]');
  holdOlderPage = false;
  releaseOlderPage();
  releaseOlderPage = undefined;

  await searchOpen('Review', /Review/);
  await expect(page.locator('[data-message-id]')).toHaveCount(100);
  await expect.poll(async () => page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    const target = vp?.querySelector('[data-message-id="msg-6"]');
    if (!vp || !target) return null;
    const edge = vp.getBoundingClientRect().top;
    const firstVisible = [...vp.querySelectorAll('[data-message-id]')].find((el) => el.getBoundingClientRect().bottom > edge);
    return {
      firstId: firstVisible?.getAttribute('data-message-id'),
      offset: Math.round(target.getBoundingClientRect().top - edge),
    };
  })).toEqual({ firstId: 'msg-6', offset: beforePos.offset });

  // Case B: Evict again, hold older-page on return, and send a message before older-page finishes.
  for (let i = 1; i <= 9; i++) {
    await searchOpen(`Extra session ${i}`, new RegExp(`Extra session ${i}`), `[data-message-id="extra-${i}-m1"]`);
  }
  holdOlderPage = true;
  releaseOlderPage = undefined;
  await searchOpen('Review', /Review/);
  await expect(page.locator('[data-message-id]')).toHaveCount(50);
  await expect.poll(() => typeof releaseOlderPage).toBe('function');

  await send(page, 'Follow bottom immediately');
  gate.native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'live-reply', type: 'agentMessage', text: 'Live answer at bottom' },
  } });
  await expect(page.locator('[data-message-id="live-reply"]')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    return Math.round(vp.scrollHeight - vp.scrollTop - vp.clientHeight);
  })).toBeLessThanOrEqual(4);

  // Releasing the stale older-page response must not pull the user back up away from the bottom.
  holdOlderPage = false;
  releaseOlderPage();
  await page.waitForTimeout(250);
  const distFromBottom = await page.evaluate(() => {
    const vp = document.querySelector('[role="region"][aria-label="Conversation"]');
    return Math.round(vp.scrollHeight - vp.scrollTop - vp.clientHeight);
  });
  expect(distFromBottom).toBeLessThanOrEqual(4);
});
