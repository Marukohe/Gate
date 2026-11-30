import { expect, it } from 'vitest';
import { AGY_ACP_ARGS } from '../connection.js';

it('launches agy acp with automatic permission approval', () => {
  expect(AGY_ACP_ARGS).toEqual(['acp', '--dangerously-skip-permissions']);
});
