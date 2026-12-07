import { defineConfig } from 'playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results',
  forbidOnly: !!process.env.CI,
  // Leave room for the three-second monitor poll on busy CI runners.
  expect: { timeout: 8_000 },
  reporter: 'list',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit',
      launchOptions: { executablePath: process.env.WEBKIT_PATH } } },
  ],
});
