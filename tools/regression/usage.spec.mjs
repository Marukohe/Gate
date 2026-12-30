import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// Share one fixed moment and time zone between mock responses and the page so reset countdowns
// and "Showing usage from HH:MM" never drift across minute or timezone boundaries.
const NOW = Date.parse('2026-06-10T14:05:59Z');
test.use({ timezoneId: 'UTC' });

test('usage overview dialog renders flat account rows, supports keyboard refresh/close and focus return, and never persists labels', async ({ page, gate }) => {
  await page.clock.setFixedTime(NOW);
  const original = gate.native.request.bind(gate.native);
  let reads = 0;
  gate.native.request = (method, params) => {
    if (method === 'account/read') {
      return { account: { email: 'mei@example.com' }, userId: 'usr-1' };
    }
    if (method === 'account/rateLimits/read') {
      reads++;
      const resetsAt = Math.floor((NOW + (5 * 24 + 21) * 3600_000) / 1000);
      return {
        accountId: 'acc-1',
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: reads > 1 ? 10 : 25, windowDurationMins: 300 },
          secondary: { usedPercent: 74, windowDurationMins: 10080, resetsAt },
        },
      };
    }
    return original(method, params);
  };

  await gate.open(page);
  const trigger = page.getByRole('button', { name: 'Usage overview', exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'Usage', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('mei@example.com', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Pro', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('progressbar', { name: 'Codex 5 hours remaining' })).toHaveAttribute('aria-valuenow', '75');
  await expect(dialog.getByRole('progressbar', { name: 'Codex 7 days remaining' })).toHaveAttribute('aria-valuenow', '26');
  await expect(dialog.getByText('resets in 5d 21h', { exact: true })).toBeVisible();

  // Keyboard Enter on Refresh keeps focus on Refresh and updates numbers.
  const refreshBtn = dialog.getByRole('button', { name: 'Refresh usage', exact: true });
  await refreshBtn.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('progressbar', { name: 'Codex 5 hours remaining' })).toHaveAttribute('aria-valuenow', '90');
  await expect(refreshBtn).toBeFocused();

  // Account label / email must never be stored in localStorage.
  const stored = await page.evaluate(() => localStorage.getItem('gate-usage-cache') ?? '');
  expect(stored).not.toContain('mei@example.com');
  expect(stored).not.toContain('"label"');

  // Escape closes dialog and restores focus to Usage overview button.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('usage dialog merges same account by lowest ageMs, separates different/unknown/legacy accounts, handles partial failure and stale retry', async ({ page, gate }) => {
  await page.clock.setFixedTime(NOW);
  const now = NOW;
  const servers = [
    { id: 'studio-codex', name: 'Studio', host: 'studio.local', port: 22, username: 'mei', createdAt: 1, tool: 'codex', toolName: 'Codex', supportsUsage: true, state: 'connected', hasMore: false, sessions: [] },
    { id: 'laptop-codex', name: 'Laptop', host: 'laptop.local', port: 22, username: 'mei', createdAt: 2, tool: 'codex', toolName: 'Codex', supportsUsage: true, state: 'connected', hasMore: false, sessions: [] },
    { id: 'work-codex', name: 'Work', host: 'work.local', port: 22, username: 'mei', createdAt: 3, tool: 'codex', toolName: 'Codex', supportsUsage: true, state: 'connected', hasMore: false, sessions: [] },
    { id: 'studio-agy', name: 'Studio', host: 'studio.local', port: 22, username: 'mei', createdAt: 4, tool: 'antigravity', toolName: 'Antigravity', supportsUsage: true, state: 'connected', hasMore: false, sessions: [] },
    { id: 'legacy-claude', name: 'Legacy', host: 'legacy.local', port: 22, username: 'mei', createdAt: 5, tool: 'claude', toolName: 'Claude Code', state: 'connected', hasMore: false, sessions: [] },
  ];

  const calls = [];
  let failLaptopCodex = false;
  let failStudioCodex = false;
  let failWorkCodex = false;
  let studioCodexUsed = 20;
  let studioCodexForcedUsed = 57; // 43% left
  let delayStudioNormal = false;
  let releaseSlowStudioNormal;
  let slowStudioNormalPromise;

  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path === '/monitor') {
      res.json({ servers, simpleMode: true, teamSessions: true });
      return;
    }
    const match = req.method === 'GET' && req.path.match(/^\/servers\/([^/]+)\/usage$/);
    if (!match) {
      next();
      return;
    }
    const id = decodeURIComponent(match[1]);
    const refresh = req.query.refresh === '1';
    calls.push({ id, refresh });

    if (id === 'studio-codex') {
      if (failStudioCodex) {
        res.status(502).json({ error: 'Studio unreachable' });
        return;
      }
      if (!refresh && delayStudioNormal) {
        await slowStudioNormalPromise;
      }
      res.json({
        buckets: [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: refresh ? studioCodexForcedUsed : studioCodexUsed, resetsAt: now + 3 * 86400_000 }] }],
        account: { key: 'k-codex-mei', label: 'mei@example.com' },
        ageMs: refresh ? 0 : 9000,
      });
      return;
    }
    if (id === 'laptop-codex') {
      if (failLaptopCodex) {
        res.status(502).json({ error: 'Laptop unreachable' });
        return;
      }
      res.json({
        buckets: [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: 12, resetsAt: now + 3 * 86400_000 }] }],
        account: { key: 'k-codex-mei', label: 'mei@example.com' },
        ageMs: 1200,
      });
      return;
    }
    if (id === 'work-codex') {
      if (failWorkCodex) {
        res.status(502).json({ error: 'Work timeout' });
        return;
      }
      res.json({
        buckets: [{ id: 'codex', plan: 'Team', windows: [{ durationMinutes: 300, usedPercent: 85, resetsAt: now + 2 * 3600_000 }] }],
        account: { key: 'k-codex-work', label: 'mei@studio.example' },
        ageMs: 10 * 60_000,
      });
      return;
    }
    if (id === 'studio-agy') {
      res.json({
        buckets: [{
          id: 'gemini', name: 'Gemini Models',
          windows: [
            { durationMinutes: 10080, usedPercent: 29, resetsAt: now + 19 * 3600_000 },
            { durationMinutes: 300, usedPercent: 15, resetsAt: now + 4 * 3600_000 },
          ],
        }],
        ageMs: 2000,
      });
      return;
    }
    if (id === 'legacy-claude') {
      // Older Gate response: omits both account and ageMs.
      res.json({
        buckets: [{ id: 'claude', name: 'Claude', windows: [{ durationMinutes: 300, usedPercent: 40 }] }],
      });
      return;
    }
    res.json({ buckets: [] });
  };

  await gate.open(page);
  await page.getByRole('button', { name: 'Usage overview', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Usage', exact: true });
  await expect(dialog).toBeVisible();

  // 5 connections merge into 4 sections: Codex mei (merged), Codex work, Antigravity Studio (unknown), Claude Legacy (unknown).
  const sections = dialog.locator('section.usage-account');
  await expect(sections).toHaveCount(4);

  // Merged Codex mei uses laptop-codex (ageMs 1200 < 9000 -> 88% left).
  const meiSection = dialog.getByRole('region', { name: 'Codex mei@example.com' });
  await expect(meiSection.getByRole('progressbar', { name: 'Codex 7 days remaining' })).toHaveAttribute('aria-valuenow', '88');

  // Different Codex account appears right next to mei.
  const workSection = dialog.getByRole('region', { name: 'Codex mei@studio.example' });
  await expect(workSection.getByRole('progressbar', { name: 'Codex 5 hours remaining' })).toHaveAttribute('aria-valuenow', '15');

  // Unknown account and legacy Gate (missing account/ageMs) both display "· account unknown" cleanly.
  await expect(dialog.getByRole('region', { name: 'Antigravity Studio' })).toContainText('Studio · account unknown');
  await expect(dialog.getByRole('region', { name: 'Claude Code Legacy' })).toContainText('Legacy · account unknown');

  // Antigravity windows are sorted shorter duration first (5 hours before 7 days).
  const agyLabels = await dialog.getByRole('region', { name: 'Antigravity Studio' }).locator('.usage-row-name').allTextContents();
  expect(agyLabels).toEqual(['Gemini · 5 hours', 'Gemini · 7 days']);

  // Partial failure + Rule 5 fallback + superseded slow read:
  // Fail preferred laptop-codex, hold studio-codex's normal read (80% left, ageMs 9000), let fallback forced read resolve first (43% left, ageMs 0).
  calls.length = 0;
  failLaptopCodex = true;
  failWorkCodex = true;
  delayStudioNormal = true;
  slowStudioNormalPromise = new Promise((resolve) => { releaseSlowStudioNormal = resolve; });
  await dialog.getByRole('button', { name: 'Refresh usage', exact: true }).click();

  await expect(meiSection.getByRole('progressbar', { name: 'Codex 7 days remaining' })).toHaveAttribute('aria-valuenow', '43');
  await expect(meiSection.getByRole('status')).toHaveCount(0);
  // Preferred laptop-codex was tried first with refresh=1, then fallback studio-codex with refresh=1.
  expect(calls.filter((c) => c.id === 'laptop-codex' && c.refresh)).toHaveLength(1);
  expect(calls.filter((c) => c.id === 'studio-codex' && c.refresh)).toHaveLength(1);

  // Release the delayed superseded normal read; it must not overwrite the 43% reading in UI or localStorage.
  releaseSlowStudioNormal();
  await expect(workSection).toHaveAttribute('data-stale', '');
  // Stale timestamp reflects server read time (NOW - ageMs = 13:55 UTC), not browser wall clock at assertion time.
  await expect(workSection).toContainText('Could not refresh. Showing usage from 13:55.');

  // Retry work-codex succeeds and clears stale state.
  failWorkCodex = false;
  await workSection.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(workSection).not.toHaveAttribute('data-stale', '');
  await expect(workSection.getByRole('button', { name: 'Try again' })).toHaveCount(0);

  // localStorage must never contain any email or label, and must preserve 43% (57% used) for studio-codex.
  const stored = await page.evaluate(() => localStorage.getItem('gate-usage-cache') ?? '');
  expect(stored).toContain('k-codex-mei');
  expect(stored).not.toContain('mei@example.com');
  expect(stored).not.toContain('mei@studio.example');
  expect(stored).not.toContain('"label"');
  expect(JSON.parse(stored)['studio-codex'].buckets[0].windows[0].usedPercent).toBe(57);

  // Reload the page with BOTH Codex mei connections failing: cached reading must stay 43%, not regress to 88% or 80%.
  failStudioCodex = true;
  delayStudioNormal = false;
  await page.reload();
  await page.getByRole('button', { name: 'Usage overview', exact: true }).click();
  const reloadedDialog = page.getByRole('dialog', { name: 'Usage', exact: true });
  await expect(reloadedDialog).toBeVisible();
  const reloadedMei = reloadedDialog.locator('section.usage-account').first();
  await expect(reloadedMei).toHaveAttribute('data-stale', '');
  await expect(reloadedMei.getByRole('progressbar', { name: 'Codex 7 days remaining' })).toHaveAttribute('aria-valuenow', '43');
  await expect(reloadedMei).toContainText('Could not refresh. Showing usage from 14:05.');
});
