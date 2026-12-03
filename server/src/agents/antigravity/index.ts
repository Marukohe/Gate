import type { AgentAdapter } from '../backend.js';
import { AgyService } from './backend.js';
import { agy } from './connection.js';

export const antigravityAdapter: AgentAdapter = {
  installer: { source: 'Google', login: ['acp', '--login'] },
  tool: {
    ...agy,
    name: 'Antigravity (agy)',
    description: 'Sign in on this SSH server with agy acp --login. Live status covers work started through Gate.',
  },
  createBackend: () => new AgyService(),
};
