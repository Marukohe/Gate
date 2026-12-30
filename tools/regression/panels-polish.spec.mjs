import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ serviceWorkers: 'block' });

function runGit(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alex Chen',
      GIT_AUTHOR_EMAIL: 'alex@example.com',
      GIT_COMMITTER_NAME: 'Alex Chen',
      GIT_COMMITTER_EMAIL: 'alex@example.com',
    },
    stdio: 'pipe',
  }).trim();
}

test('login, blank pages, and search box use flat styling and preserve copy', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(gate.origin);
  await expect(page.getByRole('heading', { name: 'Sign in to Gate', exact: true })).toBeVisible();
  const loginForm = page.locator('form.gate-login');
  await expect(loginForm).toBeVisible();
  const loginStyle = await loginForm.evaluate((el) => {
    const s = getComputedStyle(el);
    return { shadow: s.boxShadow, borderTopWidth: s.borderTopWidth, maxWidth: s.maxWidth };
  });
  expect(loginStyle.shadow).toBe('none');
  expect(loginStyle.borderTopWidth).toBe('0px');
  expect(parseFloat(loginStyle.maxWidth)).toBeCloseTo(304, 1);

  // Sign in and verify the no-conversation blank page uses page-none with GateMark.
  await page.getByLabel('Access token', { exact: true }).fill('test-access-token');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('main.page-none')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No conversation open', exact: true })).toBeVisible();
  await expect(page.getByText('Choose one in the sidebar, or start a new one with the plus beside a server.', { exact: true })).toBeVisible();

  // GlobalSearch uses flat gate-search-box styling (8px radius, no shadow) while keeping search functional.
  await page.getByRole('button', { name: 'Search Gate', exact: true }).click();
  const searchDialog = page.locator('.gate-search-box');
  await expect(searchDialog).toBeVisible();
  const searchStyle = await searchDialog.evaluate((el) => {
    const s = getComputedStyle(el);
    return { shadow: s.boxShadow, radius: s.borderRadius };
  });
  expect(searchStyle.shadow).toBe('none');
  expect(searchStyle.radius).toBe('8px');
  await expect(searchDialog.getByRole('option', { name: /Review/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(searchDialog).toHaveCount(0);

  // Empty servers state shows page-none in main pane and outline Add server button in sidebar.
  await page.route('**/api/monitor', (route) => route.fulfill({ json: { servers: [], teamSessions: true } }));
  await page.route('**/api/servers', (route) => route.fulfill({ json: [] }));
  await page.goto(gate.origin);
  await expect(page.locator('main.page-none')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add your first server', exact: true })).toBeVisible();
  await expect(page.getByText('Use this machine, or connect another one over SSH.', { exact: true })).toBeVisible();
  const emptyBox = page.locator('.monitor-empty');
  await expect(emptyBox.getByText('Servers and their sessions appear here.', { exact: true })).toBeVisible();
  await expect(emptyBox.getByRole('button', { name: 'Add server', exact: true })).toHaveAttribute('data-variant', 'outline');
});

test('switching and hiding panels preserves scroll, drafts, file location, and running terminal', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const longItems = Array.from({ length: 36 }, (_, index) => ({
    item: {
      id: `item-${index}`,
      type: 'agentMessage',
      text: index === 35 ? 'Existing history' : `Conversation message ${index}\n\n${'Detailed engineering note for scroll preservation. '.repeat(4)}`,
    },
  }));
  const origRequest = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    if (method === 'thread/items/list') return { data: longItems, nextCursor: null };
    return origRequest(method, params);
  };
  gate.native.files.set('/repo/docs/guide.md', '# Guide\n\nPanel state stays intact.');
  gate.native.files.set('/repo/README.md', '# Repo\n\nTop-level file.');

  let terminalConnections = 0;
  let terminalSocket = null;
  await page.routeWebSocket('**/ws/terminal?*', (ws) => {
    terminalConnections += 1;
    terminalSocket = ws;
    ws.send(JSON.stringify({ type: 'ready', cwd: '/repo', terminalId: 'persist-1' }));
    setTimeout(() => {
      ws.send(Buffer.from('first-output\r\n'));
    }, 40);
  });

  await gate.open(page);
  const scroller = page.getByRole('region', { name: 'Conversation', exact: true });
  await expect(scroller).toBeVisible();
  // Scroll to a middle offset (not top, not bottom) and type an unsaved conversation draft.
  await scroller.evaluate((el) => { el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.45); });
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(100);

  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Unsaved conversation draft');

  // Open Files, navigate into docs/, open guide.md, and toggle Preview via Segments.
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  const files = page.getByRole('complementary', { name: 'Session files', exact: true });
  await files.getByRole('button', { name: 'Open folder docs', exact: true }).click();
  await files.getByRole('button', { name: 'Open file guide.md', exact: true }).click();
  await expect(files.getByRole('group', { name: 'File display', exact: true })).toHaveClass(/gate-segments/);
  await files.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(files.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Switch to Git, then back to Files: selected file and directory stay intact.
  await page.getByRole('button', { name: 'Open Git', exact: true }).click();
  const gitPane = page.getByRole('complementary', { name: 'Session Git', exact: true });
  await expect(gitPane).toBeVisible();

  // Open Terminal: connects once and keeps running when hidden and reopened.
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  const term = page.getByRole('complementary', { name: 'Session terminal', exact: true });
  await expect(term.locator('.terminal-screen canvas')).toBeVisible();
  await expect.poll(() => terminalConnections).toBe(1);
  await expect(term.getByRole('heading', { name: 'Terminal', exact: true })).toBeVisible();

  // Hide terminal, switch back to Files, reopen terminal: ZERO reconnect.
  await term.getByRole('button', { name: 'Close terminal', exact: true }).click();
  await expect(term).toBeHidden();
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await expect(files.getByText('guide.md', { exact: true })).toBeVisible();
  await files.getByRole('button', { name: 'Close files', exact: true }).click();
  await expect(files).toBeHidden();

  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  await expect(term).toBeVisible();
  expect(terminalConnections).toBe(1);
  // Terminal still receives output on the same connection.
  terminalSocket.send(Buffer.from('still-alive\r\n'));
  await term.getByRole('button', { name: 'Close terminal', exact: true }).click();

  // Conversation scroll position and unsaved draft survive all panel switches.
  await expect(composer).toHaveValue('Unsaved conversation draft');
  const afterScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(Math.abs(afterScroll - savedScroll)).toBeLessThanOrEqual(4);
  expect(gate.native.writes).toHaveLength(0);
});

test('expired re-login uses flat dialog and returns to the original conversation without replaying actions', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await gate.open(page);
  const originalHash = await page.evaluate(() => location.hash);
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Keep this draft across re-login');

  // Clear auth cookie so the next authenticated API call (either polling or clicking Open files) triggers the real 401 -> gate-sign-in flow.
  await page.context().clearCookies();
  await page.getByRole('button', { name: 'Open files', exact: true }).click({ timeout: 2000 }).catch(() => {});

  const dialog = page.getByRole('dialog', { name: 'Sign in again', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveClass(/gate-expired/);
  const style = await dialog.evaluate((el) => {
    const s = getComputedStyle(el);
    return { shadow: s.boxShadow, radius: s.borderRadius };
  });
  expect(style.shadow).toBe('none');
  expect(style.radius).toBe('8px');

  // Escape must not dismiss the expired re-login dialog.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  // Re-authenticate with the real Gate auth endpoint.
  await dialog.getByLabel('Access token', { exact: true }).fill('test-access-token');
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Returns to the exact same conversation with draft preserved and zero replayed native writes.
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe(originalHash);
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Keep this draft across re-login');
  expect(gate.native.writes).toHaveLength(0);
});

test('Git panel reads, pulls, pushes, and creates a worktree branch in an isolated temporary repository', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const scratch = mkdtempSync(path.join(tmpdir(), 'gate-git-panel-'));
  const remoteDir = path.join(scratch, 'remote.git');
  const repoDir = path.join(scratch, 'repo');
  const peerDir = path.join(scratch, 'peer');
  const newWorktreeDir = path.join(scratch, 'wt-feature');
  try {
    mkdirSync(remoteDir);
    runGit(remoteDir, 'init', '--bare', '-b', 'main');
    runGit(scratch, 'clone', remoteDir, repoDir);
    runGit(repoDir, 'checkout', '-b', 'main');
    writeFileSync(path.join(repoDir, 'notes.txt'), 'line 1\n');
    runGit(repoDir, 'add', 'notes.txt');
    runGit(repoDir, 'commit', '-m', 'Initial commit');
    runGit(repoDir, 'push', '-u', 'origin', 'main');

    // Make a second local commit ready to push.
    writeFileSync(path.join(repoDir, 'notes.txt'), 'line 1\nlocal push line\n');
    runGit(repoDir, 'add', 'notes.txt');
    runGit(repoDir, 'commit', '-m', 'Local commit to push');

    // Point the test Gate session at our isolated repo inside scratch.
    gate.native.gitScratch = scratch;
    gate.native.thread.cwd = repoDir;

    await gate.open(page);
    await page.getByRole('button', { name: 'Open Git', exact: true }).click();
    const gitPane = page.getByRole('complementary', { name: 'Session Git', exact: true });
    await expect(gitPane.getByText('Local commit to push', { exact: true })).toBeVisible();

    // Verify underlined Git tabs, Segments scope switch, neutral HEAD row (no blue tint).
    const tabs = gitPane.getByRole('group', { name: 'Git views', exact: true });
    await expect(tabs).toHaveClass(/panel-tabs/);
    await expect(tabs.getByRole('button', { name: 'History', exact: true })).toHaveAttribute('data-state', 'active');
    await expect(gitPane.getByRole('group', { name: 'History scope', exact: true })).toHaveClass(/gate-segments/);
    const headRow = gitPane.locator('ol[aria-label="Commit history"] > li').first();
    await expect(headRow).toHaveClass(/bg-\(--row-selected\)/);
    await expect(headRow).not.toHaveClass(/bg-blue/);

    // Switch scope via Segments and verify it stays interactive.
    await gitPane.getByRole('button', { name: 'All branches', exact: true }).click();
    await expect(gitPane.getByRole('button', { name: 'All branches', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await gitPane.getByRole('button', { name: 'Current branch', exact: true }).click();

    // Push to the isolated bare remote.
    await gitPane.getByRole('button', { name: 'Push', exact: true }).click();
    await expect(gitPane.getByRole('status').filter({ hasText: /Push · origin\/main complete/ })).toBeVisible();
    expect(runGit(remoteDir, 'log', '-1', '--format=%s', 'main')).toBe('Local commit to push');

    // Add a commit on the isolated bare remote via a separate peer clone, then Pull via Git panel.
    runGit(scratch, 'clone', remoteDir, peerDir);
    writeFileSync(path.join(peerDir, 'remote.txt'), 'from remote\n');
    runGit(peerDir, 'add', 'remote.txt');
    runGit(peerDir, 'commit', '-m', 'Remote peer commit');
    runGit(peerDir, 'push', 'origin', 'main');

    await gitPane.getByRole('button', { name: 'Pull', exact: true }).click();
    await expect(gitPane.getByRole('status').filter({ hasText: /Pull · origin\/main complete/ })).toBeVisible();
    await expect(gitPane.getByText('Remote peer commit', { exact: true })).toBeVisible();

    // Create a new branch/worktree in the isolated scratch folder via Worktrees tab.
    await tabs.getByRole('button', { name: 'Worktrees', exact: true }).click();
    await expect(tabs.getByRole('button', { name: 'Worktrees', exact: true })).toHaveAttribute('data-state', 'active');
    await gitPane.getByRole('button', { name: 'New worktree', exact: true }).click();
    await gitPane.getByLabel('New branch', { exact: true }).fill('feat/panel-test');
    await gitPane.getByLabel('Worktree directory', { exact: true }).fill(newWorktreeDir);
    await gitPane.getByRole('button', { name: 'Create worktree', exact: true }).click();
    await expect(gitPane.getByText('feat/panel-test', { exact: true })).toBeVisible();
    expect(runGit(repoDir, 'branch', '--list', 'feat/panel-test')).toContain('feat/panel-test');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.describe('390px touch targets and overflow', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('login, expired dialog, and right-side panels have no horizontal overflow and 44px touch targets', async ({ page, gate }) => {
    gate.native.files.set('/repo/README.md', '# Hello\n\nMobile panel check.');

    // Login screen on 390px touch
    await page.goto(gate.origin);
    const tokenInput = page.getByLabel('Access token', { exact: true });
    const signInBtn = page.getByRole('button', { name: 'Sign in', exact: true });
    await expect(signInBtn).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const loginMetrics = await Promise.all([tokenInput.boundingBox(), signInBtn.boundingBox()]);
    expect(loginMetrics[0].height).toBeGreaterThanOrEqual(44);
    expect(loginMetrics[1].height).toBeGreaterThanOrEqual(44);

    // Open session on 390px touch
    await gate.open(page);
    await page.locator('button[aria-label="Open files"]:visible').first().click();
    const files = page.getByRole('complementary', { name: 'Session files', exact: true });
    await files.getByRole('button', { name: 'Open file README.md', exact: true }).click();
    await expect(files.getByRole('button', { name: 'Preview', exact: true })).toBeVisible();
    expect(await files.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const closeBox = await files.getByRole('button', { name: 'Close files', exact: true }).boundingBox();
    expect(closeBox.height).toBeGreaterThanOrEqual(44);
    expect(closeBox.width).toBeGreaterThanOrEqual(44);

    // Git panel on 390px touch (tabs height >= 44px)
    await page.route('**/api/servers/*/sessions/*/git/status', (route) => route.fulfill({
      json: { root: '/repo', branch: 'main', upstream: 'origin/main', changes: [], truncated: false },
    }));
    await page.route('**/api/servers/*/sessions/*/git/history*', (route) => route.fulfill({
      json: { scope: 'current', head: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', commits: [{
        hash: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', parents: [], subject: 'Init', author: 'Alex', date: '2026-12-30T10:00:00Z', refs: [{ kind: 'head', name: 'HEAD -> main' }],
      }], truncated: false },
    }));
    await page.locator('button[aria-label="Open Git"]:visible').first().click();
    const gitPane = page.getByRole('complementary', { name: 'Session Git', exact: true });
    const historyTab = gitPane.getByRole('button', { name: 'History', exact: true });
    await expect(historyTab).toBeVisible();
    expect((await historyTab.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await gitPane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // Expired re-login dialog on 390px touch
    await page.evaluate(() => { window.dispatchEvent(new Event('gate-sign-in')); });
    const expired = page.getByRole('dialog', { name: 'Sign in again', exact: true });
    await expect(expired).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect.poll(async () => (await expired.getByRole('button', { name: 'Sign in', exact: true }).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await expect.poll(async () => (await expired.getByLabel('Access token', { exact: true }).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  });
});
