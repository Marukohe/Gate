import type { AgentAdapter } from '../backend.js';
import { CodexService } from './backend.js';

export const codexAdapter: AgentAdapter = {
  installer: { source: 'OpenAI', npm: '@openai/codex',
    script: { url: 'https://chatgpt.com/codex/install.sh', shell: 'sh', update: ['update'], brew: 'codex' },
    login: ['login', '--device-auth'],
    checkLogin: {
      args: ['login', 'status'], required: true, includeStderr: true,
      // Only account/read can distinguish a custom provider from a missing ChatGPT account.
      loginRequired: () => undefined,
      externalAuthEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'],
      signedIn: (output, code) => code === 0 ? true : code === 1 && /not logged in/i.test(output) ? false : undefined,
    } },
  tool: {
    id: 'codex',
    name: 'Codex',
    executable: 'codex',
    description: 'Connect to existing terminal sessions through the native shared backend.',
  },
  createBackend: () => new CodexService(),
};
