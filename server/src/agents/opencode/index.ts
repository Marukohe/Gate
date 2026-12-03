import { AcpBackend } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';

const tool = {
  id: 'opencode', name: 'OpenCode', executable: 'opencode',
  description: 'Sign in on this SSH server with opencode auth login. Live status covers work started through Gate.',
};
const connectOpenCode: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...tool, args: ['acp'] });

export function createOpenCodeBackend(connector: AcpConnector = connectOpenCode) {
  return new AcpBackend(tool, connector);
}

export const openCodeAdapter: AgentAdapter = {
  installer: { source: 'OpenCode', npm: 'opencode-ai', login: ['auth', 'login'] },
  tool, createBackend: createOpenCodeBackend,
};
