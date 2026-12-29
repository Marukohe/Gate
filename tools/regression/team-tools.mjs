import { expect } from 'playwright/test';

const header = (page) => page.getByRole('group', { name: 'Team tools' });
const more = (page) => page.getByRole('button', { name: 'More team actions', exact: true });

/** Presses a button of the team's header. On phones most of them are entries of the ⋯ menu. */
export async function teamTool(page, name) {
  await expect(header(page)).toBeVisible();
  const label = new RegExp(`^${name}`), button = header(page).getByRole('button', { name: label });
  if (await button.isVisible()) { await button.click(); return; }
  await more(page).click();
  await page.getByRole('menuitem', { name: label }).click();
}

/** Limits the chat to the task with this number, or shows all of them again, through the list of tasks. */
export async function chooseTask(page, number) {
  const panel = page.getByRole('complementary', { name: 'Tasks' }).or(page.getByRole('dialog', { name: 'Tasks' }));
  if (!await panel.isVisible()) await teamTool(page, 'Tasks');
  const find = panel.getByRole('searchbox');
  if (number) await find.fill(`#${number}`);
  await panel.locator(number ? `[data-task="${number}"]` : 'button', number ? {} : { hasText: /^All tasks/ }).click();
  if (number) await expect(page.getByRole('region', { name: 'Selected task' })).toContainText(`#${number} `);
  else await expect(page.getByRole('region', { name: 'Selected task' })).toHaveCount(0);
  if (await panel.isVisible()) await panel.getByRole('button', { name: 'Close tasks' }).click();
}

/** Goes to a part of the team's settings, General or Members. */
export const settingsTab = (form, name) => form.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
