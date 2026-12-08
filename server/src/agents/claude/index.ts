import { AcpBackend, type AcpPermissionOption } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';
import { allowOnce, deny, SdkBackend, type SdkFlavor, type SdkModule } from '../sdk/backend.js';
import { readClaudeUsage } from './usage.js';

const tool = {
  id: 'claude', name: 'Claude Code', executable: 'claude',
  description: 'Sign in with claude auth login on this SSH account. Gate allows tool calls once per request; plan approvals still ask. Live status covers turns started through Gate.',
};

// Allow each tool call once. Saving "always allow" would write rules into the project's .claude/settings.local.json.
// Plan approval stays with the user because accepting it ends plan mode.
const flavor: SdkFlavor = {
  tool,
  legacyExecutables: ['claude-agent-acp'],
  load: () => import('../sdk/vendor/claude.js') as Promise<SdkModule>,
  options: (_sdk, executable, env) => ({ pathToClaudeCodeExecutable: executable.file, env }),
  permission: (toolName, input) => toolName === 'ExitPlanMode' ? [
    { id: 'approve', label: 'Approve plan', result: allowOnce },
    { id: 'keep-planning', label: 'Keep planning', result: () => deny('The user wants to keep planning.') },
  ] : allowOnce(input),
  accountUsage: (run) => readClaudeUsage({ runTool: (args, _timeout, options) => run(args, options?.stdin ?? '') }),
};

export function createClaudeBackend() { return new SdkBackend(flavor); }

// The Mac desktop child still hosts Claude Code over ACP until macOS account Gates replace it.
export function claudePermission(options: AcpPermissionOption[]) {
  if (options.some(option => option.optionId.startsWith('exit-plan-'))) return undefined;
  return options.find(option => option.kind === 'allow_once')?.optionId;
}
class ClaudeAcpBackend extends AcpBackend {
  async accountUsage(serverId: string) { return readClaudeUsage(await this.agentConnection(serverId)); }
}
const acpTool = { ...tool, executable: 'claude-agent-acp' };
const connectClaudeAcp: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...acpTool, args: [], runtime: 'node' });
export function createClaudeAcpBackend(connector: AcpConnector = connectClaudeAcp) {
  return new ClaudeAcpBackend(acpTool, connector, { autoApprove: claudePermission });
}

export const claudeAdapter: AgentAdapter = {
  installer: { source: 'Anthropic', npm: '@anthropic-ai/claude-code',
    script: { url: 'https://claude.ai/install.sh', shell: 'bash', update: ['update'], brew: 'claude-code' },
    login: ['auth', 'login'], checkLogin: ['auth', 'status'] },
  tool, createBackend: createClaudeBackend,
};
