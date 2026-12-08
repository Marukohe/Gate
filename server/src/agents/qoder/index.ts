import { AcpBackend } from '../acp/backend.js';
import { connectAcp, type AcpConnector } from '../acp/connection.js';
import type { AgentAdapter } from '../backend.js';
import type { Database } from '../../db.js';
import { lookupQoderDirectory } from './directory.js';

const tool = {
  id: 'qoder', name: 'Qoder CLI', executable: 'qodercli',
  description: 'Sign in on this SSH server with qodercli login. Live status covers work started through Gate.',
};

const connectQoder: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...tool, args: ['--acp'] });

function promptError(message: string) {
  // Qoder includes its pricing page when inference is rejected by the account's plan.
  if (/^inference\.remoteChat\.stream failed \(403\): \{"pricingUrl":"https:\/\/qoder\.com\/pricing[?"]/.test(message)) {
    return 'Qoder could not run this turn. Check your available credits and plan at qoder.com.';
  }
}

type SessionDirectories = Pick<Database, 'qoderSessionDirectory' | 'rememberQoderSessionDirectory'>;

export function createQoderBackend(connector: AcpConnector = connectQoder, directories?: SessionDirectories) {
  return new AcpBackend(tool, connector, {
    promptError,
    directoryRecovery: {
      directory: (serverId, id) => directories?.qoderSessionDirectory(serverId, id),
      lookup: lookupQoderDirectory,
      remember: (serverId, id, cwd) => directories?.rememberQoderSessionDirectory(serverId, id, cwd),
      isDirectoryError: error => error instanceof Error && /Invalid session identifier/i.test(error.message),
    },
  });
}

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
