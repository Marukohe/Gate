import { AcpBackend } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';

const tool = {
  id: 'claude', name: 'Claude Code', executable: 'claude-agent-acp',
  description: 'Install claude-agent-acp and sign in with claude auth login on this SSH account. Live status covers turns started through Gate.',
};

const connectClaude: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...tool, args: [], runtime: 'node' });

export function createClaudeBackend(connector: AcpConnector = connectClaude) {
  return new AcpBackend(tool, connector);
}

export const claudeAdapter: AgentAdapter = { tool, createBackend: createClaudeBackend };
