import { AcpBackend, type AcpPermissionOption } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';
import { readClaudeUsage } from './usage.js';

const tool = {
  id: 'claude', name: 'Claude Code', executable: 'claude-agent-acp',
  description: 'Install claude-agent-acp and sign in with claude auth login on this SSH account. Gate allows tool calls once per request; plan approvals still ask. Live status covers turns started through Gate.',
};

const connectClaude: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...tool, args: [], runtime: 'node' });

// Allow each tool call once. allow_always would write rules into the project's .claude/settings.local.json.
// Plan approval stays with the user because accepting it ends plan mode.
export function claudePermission(options: AcpPermissionOption[]) {
  if (options.some(option => option.optionId.startsWith('exit-plan-'))) return undefined;
  return options.find(option => option.kind === 'allow_once')?.optionId;
}

class ClaudeBackend extends AcpBackend {
  async accountUsage(serverId: string) {
    return readClaudeUsage(await this.agentConnection(serverId));
  }
}

export function createClaudeBackend(connector: AcpConnector = connectClaude) {
  return new ClaudeBackend(tool, connector, { autoApprove: claudePermission });
}

export const claudeAdapter: AgentAdapter = {
  installer: { source: 'Anthropic + claude-agent-acp', npm: '@agentclientprotocol/claude-agent-acp',
    companion: { executable: 'claude', npm: '@anthropic-ai/claude-code',
      script: { url: 'https://claude.ai/install.sh', shell: 'bash', update: ['update'], brew: 'claude-code' } },
    login: ['auth', 'login'], checkLogin: ['auth', 'status'] },
  tool, createBackend: createClaudeBackend,
};
