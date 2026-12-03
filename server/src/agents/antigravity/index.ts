import type { AgentAdapter } from '../backend.js';
import { AgyService } from './backend.js';
import { agy } from './connection.js';

export const antigravityAdapter: AgentAdapter = {
  installer: {
    source: 'Google', login: ['acp', '--login'],
    archive: {
      manifest(platform) {
        const target = platform.replace('-x64', '_amd64').replace('-arm64', '_arm64');
        return `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${target}.json`;
      },
      prefix: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
      member: 'antigravity',
    },
  },
  tool: {
    ...agy,
    name: 'Antigravity (agy)',
    description: 'Sign in on this SSH server with agy acp --login. Live status covers work started through Gate.',
  },
  createBackend: () => new AgyService(),
};
