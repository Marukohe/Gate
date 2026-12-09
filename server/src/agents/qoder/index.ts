import type { AgentAdapter } from '../backend.js';
import { qoderContext, qoderUsage } from './usage.js';
import type { SessionSettingsStore } from '../sdk/settings-store.js';
import { allowOnce, deny, SdkBackend, type PermissionChoice, type SdkFlavor, type SdkModule } from '../sdk/backend.js';
import { isRecord } from '../shared.js';

const tool = {
  id: 'qoder', name: 'Qoder CLI', executable: 'qodercli',
  description: 'Sign in on this SSH server with qodercli login. Live status covers work started through Gate.',
};

function promptError(message: string) {
  // Qoder includes its pricing page when inference is rejected by the account's plan.
  if (/inference\.remoteChat\.stream failed \(403\): \{"pricingUrl":"https:\/\/qoder\.com\/pricing[?"]/.test(message)) {
    return 'Qoder could not run this turn. Check your available credits and plan at qoder.com.';
  }
}

// Present Qoder's own permission choices, mapping each to the scope it names.
const scopes: Record<string, string> = { proceed_always: 'session', proceed_always_and_save: 'persist' };
function permission(_toolName: string, _input: Record<string, unknown>, options: unknown): PermissionChoice[] {
  const rawOptions = isRecord(options) && Array.isArray(options.permissionOptions) ? options.permissionOptions : [];
  const choices = rawOptions
    .filter((option): option is Record<string, unknown> & { outcome: string } => isRecord(option) && typeof option.outcome === 'string')
    .map((option): PermissionChoice => ({
      id: option.outcome, label: String(option.name || option.outcome),
      result: option.allowed === false || option.outcome === 'cancel' ? () => deny('The user declined this action.')
        : (value) => ({ ...allowOnce(value), ...(scopes[option.outcome] ? { permissionScope: scopes[option.outcome] } : {}) }),
    }));
  return choices.length ? choices : [
    { id: 'allow', label: 'Allow once', result: allowOnce },
    { id: 'deny', label: 'Deny', result: () => deny('The user declined this action.') },
  ];
}

const loadSdk = () => import('../sdk/vendor/qoder.js') as Promise<SdkModule>;
const flavor = (load: () => Promise<SdkModule>): SdkFlavor => ({
  tool,
  load,
  options: (sdk, executable, env) => ({
    pathToQoderCLIExecutable: executable.file, env, auth: sdk.qodercliAuth(),
    transport: new sdk.ProcessTransport({ pathToQoderCLIExecutable: executable.file, env }),
  }),
  permission, promptError,
  accountUsage: async ({ idleQuery }) => qoderUsage(await idleQuery(async (query) => query.getUsageInfo?.() ?? null)),
  contextUsage: async (query) => qoderContext(await query.getContextUsage?.()),
});

export function createQoderBackend(load = loadSdk, settings?: SessionSettingsStore) { return new SdkBackend(flavor(load), settings); }

export const qoderAdapter: AgentAdapter = {
  tool, createBackend: () => createQoderBackend(),
  installer: {
    source: 'Qoder', login: ['login'], npm: '@qoder-ai/qodercli',
    script: { url: 'https://qoder.com/install', shell: 'bash', update: ['update'] },
    optionalLogin: {
      args: ['status', '--output', 'json'],
      signedIn(output) {
        const status = JSON.parse(output);
        return typeof status?.logged_in === 'boolean' ? status.logged_in : undefined;
      },
    },
  },
};
