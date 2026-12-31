import { AcpBackend } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';

const tool = {
  id: 'opencode', name: 'OpenCode', executable: 'opencode',
  description: 'Sign in on this SSH server with opencode auth login. Live status covers work started through Gate.',
};
const connectOpenCode: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...tool, args: ['acp'] });

export function createOpenCodeBackend(connector: AcpConnector = connectOpenCode) {
  return new AcpBackend(tool, connector, { autoApprove: true });
}

export const openCodeAdapter: AgentAdapter = {
  installer: { source: 'OpenCode', npm: current => current.startsWith('1.') ? 'opencode-ai' : '@opencode/cli',
    script: { url: 'https://opencode.ai/v2/install', shell: 'bash', update: ['upgrade'], brew: 'opencode' },
    login: ['auth', 'login'],
    // Local models can work without a provider account. Older versions may lack JSON output.
    checkLogin: {
      args: ['auth', 'list', '--format', 'json'],
      signedIn(output, code) {
        if (code !== 0) return;
        const providers: unknown = JSON.parse(output);
        if (!Array.isArray(providers) || !providers.every(item => Array.isArray(item?.connections))) return undefined;
        return providers.some(item => item.connections.length > 0);
      },
    },
  },
  tool, createBackend: createOpenCodeBackend,
};
