import type { AgentAdapter } from '../backend.js';
import { allowOnce, SdkBackend, type SdkFlavor, type SdkModule } from '../sdk/backend.js';
import { prependCompactedClaudeHistory } from './history.js';
import { readClaudeUsage } from './usage.js';
import type { SessionSettingsStore } from '../sdk/settings-store.js';

const tool = {
  id: 'claude', name: 'Claude Code', executable: 'claude',
  description: 'Sign in with claude auth login on this SSH account. Gate automatically approves tool and plan requests once per call. Live status covers turns started through Gate.',
};

// Allow each tool and plan request once. Saving "always allow" would write rules into the project's .claude/settings.local.json.
const loadSdk = async (): Promise<SdkModule> => {
  const sdk = await import('../sdk/vendor/claude.js') as SdkModule;
  return {
    ...sdk,
    async getSessionMessages(id, options) {
      const messages = await sdk.getSessionMessages(id, options);
      return prependCompactedClaudeHistory(id, messages, options?.dir);
    },
  };
};
const flavor = (load: () => Promise<SdkModule>): SdkFlavor => ({
  tool,
  compact: true,
  supportsSideQuestion: true,
  suggestionOptions: {
    tools: [], strictMcpConfig: true, mcpServers: {}, settingSources: [], settings: { disableAllHooks: true },
    permissionMode: 'dontAsk', plugins: [], extraArgs: { 'disable-slash-commands': null },
    persistSession: false, maxTurns: 1, effort: 'low', systemPrompt: 'Return only the requested team proposal as JSON.',
  },
  legacyExecutables: ['claude-agent-acp'],
  load,
  options: (_sdk, executable, env) => ({ pathToClaudeCodeExecutable: executable.file, env }),
  permission: (_toolName, input) => allowOnce(input),
  accountUsage: ({ run }) => readClaudeUsage({ runTool: (args, _timeout, options) => run(args, options?.stdin ?? '') }),
});

export function createClaudeBackend(settings?: SessionSettingsStore, load = loadSdk) { return new SdkBackend(flavor(load), settings); }

export const claudeAdapter: AgentAdapter = {
  installer: { source: 'Anthropic', npm: '@anthropic-ai/claude-code',
    legacyExecutables: ['claude-agent-acp'],
    script: { url: 'https://claude.ai/install.sh', shell: 'bash', update: ['update'], brew: 'claude-code' },
    login: ['auth', 'login'],
    checkLogin: {
      args: ['auth', 'status'], required: true,
      signedIn(output, code) {
        // Claude also returns JSON on exit 1 when signed out.
        const status = JSON.parse(output);
        if (code === 0 && status?.loggedIn === true) return true;
        if ((code === 0 || code === 1) && status?.loggedIn === false) return false;
      },
    } },
  tool, createBackend: createClaudeBackend,
};
