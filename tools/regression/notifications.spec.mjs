import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('settings notification toggles and task completion alerts work in foreground and background', async ({ page, gate }) => {
  await page.addInitScript(() => {
    const sent = [];
    window.__notifications = sent;
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    class FakeNotification {
      static permission = 'default';
      static async requestPermission() {
        FakeNotification.permission = 'granted';
        return 'granted';
      }
      constructor(title, options = {}) {
        sent.push({ title, ...options });
      }
      close() {}
    }
    window.Notification = FakeNotification;
  });

  await gate.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const desktopSwitch = settings.getByRole('switch', { name: 'Desktop notifications', exact: true });
  const soundSwitch = settings.getByRole('switch', { name: 'Notification sound', exact: true });
  await expect(desktopSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(settings.getByRole('button', { name: 'Send a test notification', exact: true })).toHaveCount(0);

  await desktopSwitch.click();
  await expect(desktopSwitch).toHaveAttribute('aria-checked', 'true');
  await soundSwitch.click();
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'true');

  await settings.getByRole('button', { name: 'Send a test notification', exact: true }).click();
  const afterTest = await page.evaluate(() => window.__notifications.length);
  expect(afterTest).toBe(1);
  await page.keyboard.press('Escape');

  // Session detail refreshes pause in background tabs. Observe the busy state before switching away.
  const hide = hidden => page.evaluate(value => {
    window.__hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const request = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    if (method !== 'thread/compact/start') return request(method, params);
    gate.native.thread.status = { type: 'active' };
    gate.native.turns = [{ id: 'compact', status: 'inProgress' }];
    gate.native.peer.emit('event', { method: 'turn/started', params: { threadId: gate.native.thread.id } });
    return {};
  };
  const compact = page.request.post(gate.sessionUrl + '/compact');
  const running = page.getByRole('button', { name: 'Running sessions and teams', exact: true });
  await expect(running).toContainText('1');
  await expect(page.getByText('Wait for context compaction to finish.')).toBeVisible();
  await hide(true);
  gate.native.thread.status = { type: 'idle' };
  gate.native.turns[0].status = 'completed';
  gate.native.peer.emit('event', { method: 'turn/completed', params: { threadId: gate.native.thread.id } });
  expect((await compact).ok()).toBeTruthy();
  await expect(running).toContainText('0');
  expect(await page.evaluate(() => window.__notifications.length)).toBe(1);
  await hide(false);
  await expect(page.getByText('Wait for context compaction to finish.')).toHaveCount(0);

  // Start a turn so the current session transitions idle -> running.
  await page.getByLabel('Message', { exact: true }).fill('Run background check');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop current turn', exact: true })).toBeVisible();
  gate.native.peer.emit('event', { method: 'turn/started', params: { threadId: gate.native.thread.id } });
  await expect(page.getByRole('button', { name: 'Running sessions and teams', exact: true })).toContainText('1');

  // Simulate switching away to another tab, then completing the turn over WS.
  await hide(true);
  gate.native.thread.status = { type: 'idle' };
  gate.native.thread.updatedAt += 1;
  gate.native.turns[0].status = 'completed';
  gate.native.peer.emit('event', { method: 'turn/completed', params: { threadId: gate.native.thread.id } });

  await expect.poll(() => page.evaluate(() => window.__notifications.length), { timeout: 5000 }).toBe(2);
  const completed = await page.evaluate(() => window.__notifications[1]);
  expect(completed.title).toBe('Review');
  expect(completed.body).toContain('Task completed');
  expect(completed.silent).toBe(true);
});
