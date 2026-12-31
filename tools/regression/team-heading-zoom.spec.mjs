import { expect } from 'playwright/test';
import { test } from './gate.mjs';

async function inspectHeader(page) {
  return page.evaluate(() => {
    const header = document.querySelector('.gate-workspace .gate-header');
    const hRect = header.getBoundingClientRect();
    const vw = window.innerWidth;
    const items = [];
    for (const el of header.querySelectorAll('button, .team-title')) {
      const style = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || r.width === 0 || r.height === 0) continue;
      items.push({
        label: el.getAttribute('aria-label') || el.className,
        isButton: el.tagName === 'BUTTON',
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
    }
    const issues = [];
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      if (a.isButton) {
        if (a.left < -0.5 || a.right > vw + 0.5 || a.right > hRect.right + 0.5) {
          issues.push(`offscreen:${a.label}(${a.left.toFixed(1)}..${a.right.toFixed(1)} vs ${vw})`);
        }
        if (a.scrollWidth > a.clientWidth + 1) {
          issues.push(`clipped:${a.label}(${a.scrollWidth}>${a.clientWidth})`);
        }
      }
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 0.5 && overlapY > 0.5) {
          issues.push(`overlap:${a.label}&${b.label}(${overlapX.toFixed(1)}px)`);
        }
      }
    }
    return { issues, visibleButtons: items.filter((x) => x.isButton).map((x) => x.label) };
  });
}

test('team heading collapses tools by rem across 100%-200% zoom and widths without overlap, clipping, or losing panel/focus', async ({ page, gate }) => {
  test.setTimeout(90_000);
  const serverId = gate.serverUrl.split('/').at(-1);
  const team = gate.teamStore.createTeam('Checkout Release & QA', 'Keep heading crisp at every font size', [
    { handle: 'Lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
    { handle: 'Omar', role: 'developer', duty: 'Dev', serverId, cwd: '/repo' },
    { handle: 'Rae', role: 'reviewer', duty: 'Rev', serverId, cwd: '/repo' },
    { handle: 'Kai', role: 'developer', duty: 'Dev', serverId, cwd: '/repo' },
  ]);
  const members = gate.teamStore.members(team.id);
  for (let i = 1; i <= 12; i++) {
    const task = gate.teamStore.createTask(team.id, `Open task ${i}`, 1);
    gate.teamStore.updateTask(task.id, { phase: 'working' });
  }
  for (let i = 1; i <= 11; i++) {
    gate.teamStore.backlog.add({ teamId: team.id, title: `Backlog item ${i}`, text: 'Follow up', memberId: members[0].id });
  }
  gate.teamStore.addMessage({ teamId: team.id, from: 'user', kind: 'message', text: 'Check enlarged text.', payload: {} });

  const fakeActivity = members.slice(0, 3).map((m) => ({
    memberId: m.id, state: 'running', doing: 'working', startedAt: Date.now() - 60_000,
  }));
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path === `/teams/${team.id}`) {
      const json = res.json.bind(res);
      res.json = (body) => json({ ...body, activity: fakeActivity });
    }
    next();
  };

  await page.addInitScript(() => {
    localStorage.setItem('gate-team-panel', 'none');
  });
  await gate.open(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${gate.origin}/#team/${team.id}`);
  await expect(page.getByRole('textbox', { name: 'Message the team' })).toBeVisible();

  // Create a real unsaved settings draft so the unsaved dot / menu badge is exercised throughout.
  await page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Team settings', exact: true }).click();
  await page.getByRole('form', { name: 'Team settings' }).getByLabel('Team name', { exact: true }).fill('Checkout Release Draft');
  await page.getByRole('button', { name: 'Back to the chat', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Team settings, unsaved changes', exact: true })).toBeVisible();

  const cases = [
    [100, 1280, true], [100, 1024, true], [100, 768, false], [100, 390, false], [100, 320, false],
    [125, 1280, true], [125, 1024, true], [125, 768, false], [125, 390, false], [125, 320, false],
    [150, 1280, true], [150, 1280, false], [150, 1024, true], [150, 768, false], [150, 390, false], [150, 320, false],
    [200, 1280, true], [200, 1280, false], [200, 1024, true], [200, 768, true], [200, 768, false], [200, 390, false], [200, 320, false],
  ];
  const toggleSidebar = async (wantOpen) => {
    const close = page.getByRole('button', { name: 'Close sidebar', exact: true });
    const open = page.getByRole('button', { name: 'Open sidebar', exact: true });
    if (wantOpen && await open.isVisible()) await open.click();
    if (!wantOpen && await close.isVisible()) await close.click();
  };

  for (const [zoom, width, sidebar] of cases) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate((pct) => { document.documentElement.style.fontSize = `${pct}%`; }, zoom);
    if (width >= 768) await toggleSidebar(sidebar);
    await expect.poll(async () => (await inspectHeader(page)).issues, { message: `${zoom}% w=${width} sb=${sidebar}` }).toEqual([]);
  }

  // Paused ("Resume" label) + closed sidebar + unsaved changes across critical expansion thresholds must stay clean,
  // and whenever Search Gate is visible its center must hit Search Gate itself (never Team settings).
  expect((await page.request.put(`${gate.origin}/api/teams/${team.id}`, { headers: { Origin: gate.origin }, data: { paused: true } })).ok()).toBe(true);
  await expect(page.getByText('The team is paused.', { exact: false })).toBeVisible();
  for (const [zoom, width] of [
    [125, 826], [125, 866],
    [150, 992], [150, 1040], [150, 1280],
    [200, 1280], [200, 1322], [200, 1386], [200, 390], [200, 320],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate((pct) => { document.documentElement.style.fontSize = `${pct}%`; }, zoom);
    if (width >= 768) await toggleSidebar(false);
    await expect.poll(async () => (await inspectHeader(page)).issues, { message: `paused ${zoom}% w=${width}` }).toEqual([]);
    const searchHit = await page.evaluate(() => {
      const btn = document.querySelector('.gate-workspace .gate-header > [aria-label="Search Gate"]');
      if (!btn || !btn.getClientRects().length) return 'hidden';
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit === btn || btn.contains(hit) ? 'hit' : `blocked:${hit?.getAttribute?.('aria-label') || hit?.tagName}`;
    });
    expect(['hidden', 'hit'], `paused ${zoom}% w=${width} search hit`).toContain(searchHit);
  }
  // System fonts differ in width. Wider letters must not push the buttons over each other where the tools just fit.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '100%';
    document.querySelector('.team-toolbar').style.letterSpacing = '0.06em';
  });
  for (const width of [694, 720, 758, 780]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator('.gate-workspace .gate-header > [aria-label="Search Gate"]')).toBeVisible();
    await expect.poll(async () => (await inspectHeader(page)).issues, { message: `paused, wide letters w=${width}` }).toEqual([]);
  }
  await page.evaluate(() => { document.querySelector('.team-toolbar').style.letterSpacing = ''; });
  expect((await page.request.put(`${gate.origin}/api/teams/${team.id}`, { headers: { Origin: gate.origin }, data: { paused: false } })).ok()).toBe(true);
  await expect(page.getByText('The team is paused.', { exact: false })).toHaveCount(0);

  // At 200% on 320px, both Members and Tasks collapse into ⋯; menu and all its items/badges must fit without horizontal overflow.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  const more = page.getByRole('button', { name: 'More team actions', exact: true });
  await expect(more).toBeVisible();
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  const menuMetrics = await menu.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const clipped = [...el.querySelectorAll('[role="menuitem"], [role="menuitem"] small')]
      .filter((node) => node.getBoundingClientRect().right > r.right + 1)
      .map((node) => node.textContent?.trim());
    return {
      left: r.left,
      right: r.right,
      overflowX: el.scrollWidth - el.clientWidth,
      clipped,
    };
  });
  expect(menuMetrics.left).toBeGreaterThanOrEqual(0);
  expect(menuMetrics.right).toBeLessThanOrEqual(321);
  expect(menuMetrics.overflowX).toBeLessThanOrEqual(1);
  expect(menuMetrics.clipped).toEqual([]);
  await expect(menu.getByRole('menuitem', { name: /^Members/ })).toContainText('3 working');
  await expect(menu.getByRole('menuitem', { name: /^Tasks/ })).toContainText('12');
  await expect(menu.getByRole('menuitem', { name: /^Backlog/ })).toContainText('11');
  await expect(menu.getByRole('menuitem', { name: /^Team settings/ })).toContainText('Unsaved');
  await expect(menu.getByRole('menuitem', { name: /^Search/ })).toBeVisible();
  // Opening Tasks from ⋯ and closing it returns focus to ⋯.
  await menu.getByRole('menuitem', { name: /^Tasks/ }).click();
  const tasksDialog = page.getByRole('dialog', { name: 'Tasks' });
  await expect(tasksDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tasksDialog).toHaveCount(0);
  await expect(more).toBeFocused();

  // Zooming 100% -> 200% at 1280px keeps an open docked panel open and returns focus to ⋯ when closed.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  await toggleSidebar(true);
  const backlogBtn = page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: /^Backlog/ });
  await expect(backlogBtn).toBeVisible();
  await backlogBtn.click();
  const backlogPanel = page.getByRole('complementary', { name: 'Backlog' });
  await expect(backlogPanel).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(backlogPanel).toBeVisible();
  await expect(backlogBtn).toBeHidden();
  await expect(more).toBeVisible();
  await backlogPanel.getByRole('button', { name: 'Close backlog', exact: true }).click();
  await expect(backlogPanel).toHaveCount(0);
  await expect(more).toBeFocused();

  // Shrinking across the 800px docked threshold (1280 -> 768) keeps an explicitly opened panel alive as a sheet with focus inside,
  // and widening back (768 -> 1280) carries it back to a docked panel with focus inside.
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  await expect(backlogBtn).toBeVisible();
  await backlogBtn.click();
  await expect(backlogPanel).toBeVisible();
  await page.setViewportSize({ width: 768, height: 800 });
  const backlogSheet = page.getByRole('dialog', { name: 'Backlog' });
  await expect(backlogSheet).toBeVisible();
  expect(await backlogSheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(backlogPanel).toBeVisible();
  expect(await backlogPanel.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.setViewportSize({ width: 768, height: 800 });
  await expect(backlogSheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(backlogSheet).toHaveCount(0);
  await expect(more).toBeFocused();

  // Opening ⋯ by keyboard at 200% zoom and moving focus into a menuitem, then returning to 100% zoom,
  // must close the menu and move focus to a visible toolbar button instead of dropping to body.
  await page.setViewportSize({ width: 1280, height: 800 });
  await toggleSidebar(true);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(more).toBeVisible();
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('ArrowDown');
  expect(await page.evaluate(() => !!document.activeElement?.closest('.team-menu'))).toBe(true);
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: /^Members/ })).toBeFocused();

  // Toggling across the 40em (640px content-box) breakpoint at 100% zoom must always keep ⋯, Simple, and Search Gate in sync
  // (guards against Chromium's nested-container rem invalidation bug).
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  await toggleSidebar(false);
  const simple = page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Simple mode', exact: true });
  const search = page.locator('.gate-workspace .gate-header > [aria-label="Search Gate"]');
  for (let i = 0; i < 12; i++) {
    const w = i % 2 === 0 ? 640 : 700;
    await page.setViewportSize({ width: w, height: 800 });
    const expectWide = w === 700;
    await expect(simple, `toggle #${i} (${w}px): Simple`).toBeVisible({ visible: expectWide });
    await expect(search, `toggle #${i} (${w}px): Search`).toBeVisible({ visible: expectWide });
    await expect(more, `toggle #${i} (${w}px): More`).toBeVisible({ visible: !expectWide });
  }
  for (const w of [640, 650, 660, 670, 680, 690, 700, 690, 680, 670, 660, 650, 640]) {
    await page.setViewportSize({ width: w, height: 800 });
    const synced = await page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('[aria-label="Simple mode"]')).display !== 'none';
      const q = getComputedStyle(document.querySelector('.gate-workspace .gate-header > [aria-label="Search Gate"]')).display !== 'none';
      const m = getComputedStyle(document.querySelector('[aria-label="More team actions"]')).display !== 'none';
      return s === q && m !== s;
    });
    expect(synced, `step ${w}px keeps Simple/Search/More in sync`).toBe(true);
  }

  // At 100% zoom on common 360px and 375px phone widths, Open sidebar keeps its original 32px width.
  for (const w of [360, 375]) {
    await page.setViewportSize({ width: w, height: 800 });
    const openBtn = page.getByRole('button', { name: 'Open sidebar', exact: true });
    await expect(openBtn).toBeVisible();
    expect(Math.round((await openBtn.boundingBox()).width)).toBe(32);
  }

  // Focusing a wide toolbar button and zooming 100% -> 200% moves focus to ⋯ instead of losing it to body,
  // and zooming 200% -> 100% moves focus back into the toolbar when ⋯ hides.
  await page.setViewportSize({ width: 1280, height: 800 });
  await toggleSidebar(true);
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  const simpleBtn = page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Simple mode', exact: true });
  await expect(simpleBtn).toBeVisible();
  await simpleBtn.focus();
  await expect(simpleBtn).toBeFocused();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(more).toBeFocused();
  await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
  await expect(page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: /^Members/ })).toBeFocused();
});

test.describe('touch menu at 200% zoom', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('⋯ stays tappable and opens hidden Members and Tasks sheets on a phone, and touch + paused never overlaps', async ({ page, gate }) => {
    const serverId = gate.serverUrl.split('/').at(-1);
    const team = gate.teamStore.createTeam('Touch Zoom Team', 'Tap test', [
      { handle: 'Lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
      { handle: 'Omar', role: 'developer', duty: 'Dev', serverId, cwd: '/repo' },
      { handle: 'Rae', role: 'reviewer', duty: 'Rev', serverId, cwd: '/repo' },
      { handle: 'Kai', role: 'developer', duty: 'Dev', serverId, cwd: '/repo' },
    ]);
    const members = gate.teamStore.members(team.id);
    for (let i = 1; i <= 12; i++) {
      const task = gate.teamStore.createTask(team.id, `Open task ${i}`, 1);
      gate.teamStore.updateTask(task.id, { phase: 'working' });
    }
    for (let i = 1; i <= 11; i++) {
      gate.teamStore.backlog.add({ teamId: team.id, title: `Backlog item ${i}`, text: 'Follow up', memberId: members[0].id });
    }
    const fakeActivity = members.slice(0, 3).map((m) => ({
      memberId: m.id, state: 'running', doing: 'working', startedAt: Date.now() - 60_000,
    }));
    gate.native.beforeApi = (req, res, next) => {
      if (req.method === 'GET' && req.path === `/teams/${team.id}`) {
        const json = res.json.bind(res);
        res.json = (body) => json({ ...body, activity: fakeActivity });
      }
      next();
    };
    await page.addInitScript(() => { localStorage.setItem('gate-sidebar-open', 'false'); });
    await gate.open(page);
    await page.goto(`${gate.origin}/#team/${team.id}`);
    await expect(page.getByRole('textbox', { name: 'Message the team' })).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const more = page.getByRole('button', { name: 'More team actions', exact: true });
    await expect(more).toBeVisible();
    const box = await more.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    // Emulated WebKit taps also send a mousedown that closes non-modal Radix menus (see sidebar.spec.mjs).
    await more.click();
    const membersItem = page.getByRole('menuitem', { name: /^Members/ });
    await expect(membersItem).toBeVisible();
    expect((await membersItem.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await membersItem.click();
    await expect(page.getByRole('dialog', { name: 'Members' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Touch + 100% zoom + 1024px landscape tablet + open sidebar expands the full toolbar (no ⋯) cleanly both running and paused.
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
    const openSb = page.getByRole('button', { name: 'Open sidebar', exact: true });
    if (await openSb.isVisible()) await openSb.click();
    const checkLandscapeTablet = async (label) => {
      await expect(more, label).toBeHidden();
      await expect(page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Simple mode', exact: true }), label).toBeVisible();
      await expect(page.locator('.gate-workspace .gate-header > [aria-label="Search Gate"]'), label).toBeVisible();
      await expect.poll(async () => (await inspectHeader(page)).issues, { message: label }).toEqual([]);
    };
    await checkLandscapeTablet('touch 100% 1024px sidebar-open running');

    // Touch + paused ("Resume" label) + 3 working + 12 tasks + 11 backlog must not overlap on landscape tablet (sidebar open)
    // or at closed-sidebar thresholds 150%/1024, 200%/1366, and 100%/700.
    expect((await page.request.put(`${gate.origin}/api/teams/${team.id}`, { headers: { Origin: gate.origin }, data: { paused: true } })).ok()).toBe(true);
    await expect(page.getByText('The team is paused.', { exact: false })).toBeVisible();
    await checkLandscapeTablet('touch 100% 1024px sidebar-open paused');
    const closeSb = page.getByRole('button', { name: 'Close sidebar', exact: true });
    if (await closeSb.isVisible()) await closeSb.click();
    for (const [zoom, width] of [[150, 1024], [200, 1366], [100, 700]]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((pct) => { document.documentElement.style.fontSize = `${pct}%`; }, zoom);
      await expect.poll(async () => (await inspectHeader(page)).issues, { message: `touch paused ${zoom}% w=${width}` }).toEqual([]);
    }
  });
});
