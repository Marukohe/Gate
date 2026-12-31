import { ApiError } from '@/lib/api';

export type SshField = 'host' | 'port' | 'username' | 'password' | 'privateKeyPath' | 'passphrase';
export interface SshProblem { cause: string; next?: string; fields: SshField[]; details?: string }
export interface SshInput { host: string; port: string; keyPath: string; password: boolean }

/** What went wrong with an SSH connection and what to do next. Errors without a known code keep their own text. */
export function sshProblem(error: unknown, { host, port, keyPath, password }: SshInput): SshProblem {
  const message = error instanceof Error ? error.message : 'Request failed';
  const body = (error instanceof ApiError ? error.body : undefined) as { errorCode?: unknown; system?: unknown; arch?: unknown } | null | undefined;
  switch (body?.errorCode) {
    case 'auth_failed': return password
      ? { cause: 'Wrong username or password.', next: 'Check both, then try again.', fields: ['username', 'password'] }
      : { cause: 'The server did not accept this key.', next: 'Check the username, or add the public key to ~/.ssh/authorized_keys on the server.', fields: ['username', 'privateKeyPath'] };
    case 'passphrase_required': return { cause: 'This key needs a passphrase.', fields: ['passphrase'] };
    case 'passphrase_incorrect': return { cause: 'This passphrase is not right.', next: 'Try again, or choose another key.', fields: ['passphrase'] };
    case 'key_not_found': return { cause: `There is no key at ${keyPath}.`, next: 'Enter a path on the machine running Gate.', fields: ['privateKeyPath'] };
    case 'key_unreadable': return { cause: `Gate cannot read ${keyPath}.`, next: 'Check the path and its permissions on the machine running Gate.', fields: ['privateKeyPath'] };
    case 'key_invalid': return { cause: 'This file is not a private key.', next: /\.pub$/i.test(keyPath) ? 'Choose the file without .pub.' : 'Choose another file.', fields: ['privateKeyPath'] };
    case 'host_not_found': return { cause: `Cannot find ${host}.`, next: 'Check the host name.', fields: ['host'] };
    case 'connection_refused': return { cause: `Nothing answers on port ${port}.`, next: 'Check the port, and that SSH is running on the server.', fields: ['port'] };
    case 'timeout': return { cause: `${host} did not answer.`, next: 'Check the address, and that the server is on and can be reached from the machine running Gate.', fields: ['host'] };
    case 'not_ssh': return { cause: `Port ${port} is not an SSH port.`, next: 'Check the port. SSH usually uses 22.', fields: ['port'] };
    case 'unsupported_system': {
      const { system, arch } = body;
      const found = typeof system === 'string' && system && typeof arch === 'string' && arch ? `It has ${system} on ${arch}. ` : '';
      return { cause: 'Gate cannot run on this server.', next: `${found}Gate needs Linux or macOS on x64 or arm64.`, fields: [] };
    }
    case 'other': return { cause: 'Could not connect.', fields: [], details: message };
  }
  return { cause: message, fields: [] };
}

export const keyName = (path: string) => path.split('/').pop() || path;
