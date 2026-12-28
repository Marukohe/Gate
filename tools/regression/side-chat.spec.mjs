import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ withClaude: true });

for (const width of [1440, 390]) {
  test(`side chat stays with the conversation when visiting a team at ${width}px`, async ({ page, gate }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const serverId = gate.claudeId;
    const { id } = gate.teamStore.createTeam('Atlas', 'Plan the next release',
      ['lead', 'developer', 'reviewer'].map((role, i) => ({ handle: ['Mira', 'Kai', 'Sam'][i], role, duty: '', serverId, cwd: '/atlas' })));
    const [lead, dev] = gate.teamStore.members(id);
    const note = (from, text) => gate.teamStore.addMessage({ teamId: id, from, kind: 'message', text });
    note('user', 'Can we share a preview before launch?');
    note(lead.id, 'Yes. We can try the new search page with the team first.');
    note(dev.id, 'The preview is ready for desktop and mobile.');
    gate.secondary.sessions.set('search', { id: 'search', name: 'Search', cwd: '/atlas',
      state: 'idle', canInput: true, updatedAt: Date.now() });
    gate.secondary.items = new Map([['search', [
      { id: 'question', kind: 'user', text: 'What changed in the search preview?' },
      { id: 'answer', kind: 'assistant', text: 'The preview groups results by project. You can also narrow the list by file type.' },
    ]]]);
    const calls = [];
    gate.secondary.sideQuestion = (server, session, question, history) => {
      calls.push({ server, session, question, history });
      return { response: 'Yes. The filters stay visible above the results.' };
    };
    await gate.open(page);
    const button = name => page.getByRole('button', { name, exact: true });
    const session = '#session/' + serverId + '/search';
    await page.evaluate(hash => { location.hash = hash; }, session);
    await expect(button('Open side chat')).toBeVisible();
    expect(await page.locator('.gate-workspace .gate-header').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const draft = page.getByRole('textbox', { name: 'Message', exact: true });
    await draft.fill('Try the new filters');
    await button('Open side chat').click();
    const side = page.getByRole('complementary', { name: 'Side chat' });
    const question = 'Do filters work on mobile?';
    await side.getByLabel('Side question', { exact: true }).fill(question);
    await button('Send side question').click();
    await expect(side).toContainText('The filters stay visible');
    expect(calls).toEqual([{ server: serverId, session: 'search', question, history: undefined }]);
    if (width === 390) await expect(draft).not.toBeVisible();
    else await expect(draft).toBeVisible();
    await page.evaluate(hash => { location.hash = hash; }, '#team/' + id);
    await expect(page.getByRole('log', { name: 'Group messages' })).toContainText('The preview is ready');
    await expect(side).toHaveCount(0);
    await expect(button('Open side chat')).toHaveCount(0);
    await page.goBack();
    await expect(draft).toHaveValue('Try the new filters');
    await button('Open side chat').click();
    await expect(side).toContainText('The filters stay visible');
    await button('Close side chat').click();
    await expect(draft).toBeVisible();
    await draft.fill('/btw What about tablets?');
    await button('Ask side question').click();
    await expect(side).toContainText('What about tablets?');
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].history).toEqual([{ question, response: 'Yes. The filters stay visible above the results.' }]);
    expect(gate.native.writes).toHaveLength(0);
  });
}

test('side chat fits beside the return and next buttons in narrow conversations', async ({ page, gate }) => {
  for (const id of ['Search', 'Files']) {
    gate.secondary.sessions.set(id, { id, name: id, cwd: '/atlas', state: 'waiting', updatedAt: Date.now(), canInput: true });
  }
  gate.secondary.sideQuestion = () => ({ response: 'Yes' });
  await gate.open(page);
  await page.getByRole('button', { name: 'Sessions and teams needing you' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Search/ }).click();
  const header = page.locator('.gate-workspace .gate-header');
  await expect(header.getByRole('button', { name: 'Open side chat' })).toBeVisible();
  await expect(header.getByRole('button', { name: /^Next needs you/ })).toBeVisible();
  for (const width of [390, 360, 320, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => header.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('button')].every(button => {
        const rect = button.getBoundingClientRect();
        return !rect.width || button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }))).toBe(true);
  }
});
