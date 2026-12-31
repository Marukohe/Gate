import type { AgentAdapter } from '../backend.js';
import { AgyService } from './backend.js';
import { agy } from './connection.js';

export const antigravityAdapter: AgentAdapter = {
  installer: {
    source: 'Google', login: ['acp', '--login'],
    // An unauthenticated ACP session/list fails with -32000.
    checkLogin: {
      args: ['login', '--status'], required: true, connectionProvesLogin: true, includeStderr: true,
      signedIn: (output, code) => code === 0 ? true : code === 1 && /not signed in/i.test(output) ? false : undefined,
    },
    script: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash', update: ['update'] },
    manifest(platform) {
      const target = platform.replace('-x64', '_amd64').replace('-arm64', '_arm64');
      return `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${target}.json`;
    },
  },
  tool: {
    ...agy,
    name: 'Antigravity (agy)',
    description: 'Sign in on this SSH server with agy acp --login. Live status covers work started through Gate.',
  },
  createBackend: () => new AgyService(),
};
