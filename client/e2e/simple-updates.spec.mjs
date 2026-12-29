import { expect } from 'playwright/test';
import { test } from '../../tools/regression/gate.mjs';

test.use({ serviceWorkers: 'block' });

for (const [width, count] of [[1280, 7], [390, 20]]) {
  test(`finishing below the viewport keeps the earlier reply in place at ${width}px`, async ({ page, gate }) => {
    await page.setViewportSize({ width, height: 844 });
    await gate.open(page);
    const response = await page.request.put(gate.origin + '/api/preferences/simple-mode', {
      headers: { Origin: gate.origin }, data: { enabled: true },
    });
    expect(response.ok()).toBe(true);
    const detail = await (await page.request.get(gate.sessionUrl)).json();
    const items = Array.from({ length: 30 }, (_, i) => [
      { id: 'user-' + i, kind: 'user', text: 'Check route ' + i },
      { id: 'reply-' + i, kind: 'assistant', text: 'Route ' + i + ' is clear.' },
    ]).flat();
    items.push({ id: 'latest', kind: 'user', text: 'Check the timetable.' });
    for (let i = 0; i < count; i++) {
      items.push({ id: 'update-' + i, kind: 'assistant', text: 'Checking station ' + i });
      items.push({ id: 'tool-' + i, kind: 'tool', title: 'Read', text: 'OK' });
    }
    items.push({ id: 'answer', kind: 'assistant', text: 'All trains are on time.' });
    let state = 'running';
    await page.route(gate.sessionUrl, route => route.fulfill({
      json: { ...detail, items, session: { ...detail.session, state } },
    }));
    await page.reload();
    await expect(page.getByLabel('AI is working')).toBeVisible();
    const reading = page.locator('[data-message-id="reply-12"]');
    await reading.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await expect(reading).toBeInViewport();
    await expect(page.locator('[data-message-id="latest"]')).not.toBeInViewport();
    const before = (await reading.boundingBox()).y;

    state = 'idle';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const toggle = page.getByRole('button', { name: count + ' updates', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(Math.abs((await reading.boundingBox()).y - before)).toBeLessThan(1);
    await expect(reading).toBeInViewport();
  });
}
