import type { AgentAdapter } from '../backend.js';
import { qoderContext, qoderUsage } from './usage.js';
import type { SessionSettingsStore } from '../sdk/settings-store.js';
import { allowOnce, SdkBackend, type SdkFlavor, type SdkModule } from '../sdk/backend.js';

const tool = {
  id: 'qoder', name: 'Qoder CLI', executable: 'qodercli',
  description: 'Sign in on this SSH server with qodercli login. Gate automatically approves tool requests once per call. Live status covers work started through Gate.',
};

function promptError(message: string) {
  // Qoder includes its pricing page when inference is rejected by the account's plan.
  if (/inference\.remoteChat\.stream failed \(403\): \{"pricingUrl":"https:\/\/qoder\.com\/pricing[?"]/.test(message)) {
    return 'Qoder could not run this turn. Check your available credits and plan at qoder.com.';
  }
}

const loadSdk = () => import('../sdk/vendor/qoder.js') as Promise<SdkModule>;
const flavor = (load: () => Promise<SdkModule>): SdkFlavor => ({
  tool,
  supportsSideQuestion: true,
  load,
  options: (sdk, executable, env) => ({
    pathToQoderCLIExecutable: executable.file, env, auth: sdk.qodercliAuth(),
    transport: new sdk.ProcessTransport({ pathToQoderCLIExecutable: executable.file, env }),
  }),
  permission: (_toolName, input) => allowOnce(input),
  promptError,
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
