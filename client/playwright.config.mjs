import config from '../tools/regression/playwright.config.mjs';

export default { ...config, testDir: './e2e', outputDir: '../test-results/client' };
