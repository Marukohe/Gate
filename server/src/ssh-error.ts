import type { SshErrorCode } from './types.js';

// Only these messages may cross the SSH connection boundary. Parser diagnostics can
// include data from the key file, and disconnect messages come from the peer.
const messages: Record<SshErrorCode, string> = {
  auth_failed: 'SSH authentication failed. Check the username and password or key.',
  passphrase_required: 'This SSH key needs a passphrase.',
  passphrase_incorrect: 'Could not unlock the SSH key. Check its passphrase.',
  key_not_found: 'The SSH key file was not found. Check its path on the machine running Gate.',
  not_ssh: 'This port did not respond with SSH. Check the SSH port.',
  key_unreadable: 'Gate could not read the SSH key file. Check its path and permissions.',
  key_invalid: 'Gate could not use this file as an SSH private key. Check the file and key format.',
  host_not_found: 'Could not find the SSH host. Check its name or IP address.',
  connection_refused: 'The server refused the SSH connection. Check the port and whether SSH is running.',
  timeout: 'The SSH connection timed out. Check the network and server address.',
  unsupported_system: 'Gate supports Linux and macOS on x64 and arm64. This system is not supported.',
  other: 'Could not connect over SSH. Check the server settings and try again.',
};

export class SshError extends Error {
  constructor(readonly errorCode: SshErrorCode, readonly platform?: { system: string; arch: string }) {
    super(messages[errorCode]);
  }
}

export function sshFailure(error: unknown): SshError {
  if (error instanceof SshError) return error;
  const { code, level } = (error ?? {}) as { code?: unknown; level?: unknown };
  if (level === 'client-authentication') return new SshError('auth_failed');
  if (level === 'client-timeout' || code === 'ETIMEDOUT') return new SshError('timeout');
  if (code === 'ENOTFOUND') return new SshError('host_not_found');
  if (code === 'ECONNREFUSED') return new SshError('connection_refused');
  return new SshError('other');
}

// Only classify synchronous ssh2 key parsing failures, never server-supplied text.
export function keyFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Cannot parse privateKey:')) {
    if (/no passphrase given/i.test(message)) return new SshError('passphrase_required');
    if (/bad passphrase/i.test(message)) return new SshError('passphrase_incorrect');
    return new SshError('key_invalid');
  }
  if (message.startsWith('privateKey value does not contain')) return new SshError('key_invalid');
  return sshFailure(error);
}
