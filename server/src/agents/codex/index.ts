import type { AgentAdapter } from '../backend.js';
import { CodexService } from './backend.js';

export const codexAdapter: AgentAdapter = {
  installer: { source: 'OpenAI', npm: '@openai/codex',
    script: { url: 'https://chatgpt.com/codex/install.sh', shell: 'sh', update: ['update'], brew: 'codex' },
    login: ['login', '--device-auth'], checkLogin: ['login', 'status'] },
  tool: {
    id: 'codex',
    name: 'Codex',
    executable: 'codex',
    description: 'Connect to existing terminal sessions through the native shared backend.',
  },
  createBackend: () => new CodexService(),
};
