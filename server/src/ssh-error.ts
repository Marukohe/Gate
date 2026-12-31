import { promises as fs } from 'node:fs';
import { isIPv4 } from 'node:net';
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

const unreachable = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN']);

export function sshFailure(error: unknown): SshError {
  if (error instanceof SshError) return error;
  const { code, level } = (error ?? {}) as { code?: unknown; level?: unknown };
  if (level === 'client-authentication') return new SshError('auth_failed');
  if (level === 'client-timeout' || (typeof code === 'string' && unreachable.has(code))) return new SshError('timeout');
  // Node may combine failures for all the addresses of a single host.
  if (error instanceof AggregateError && error.errors.some(e => unreachable.has(e?.code))) return new SshError('timeout');
  if (code === 'ENOTFOUND') return new SshError('host_not_found');
  if (code === 'ECONNREFUSED') return new SshError('connection_refused');
  return new SshError('other');
}

// Bun 1.4.5 also reports ECONNREFUSED when a LAN host never answers. Allow for a slow
// round trip, but prefer address guidance near the usual three-second resolution timeout.
export async function sshConnectFailure(error: unknown, elapsedMs: number): Promise<SshError> {
  const failure = sshFailure(error);
  if (!process.versions.bun || failure.errorCode !== 'connection_refused') return failure;
  if (elapsedMs >= 2000) return new SshError('timeout');

  // Concurrent connections can share an ARP lookup and fail together, even if one
  // just started. Check for an unresolved destination without probing it again.
  const address = (error as { address?: string }).address;
  if (process.platform === 'linux' && address && isIPv4(address) && !address.startsWith('127.')) {
    const arp = await fs.readFile('/proc/net/arp', 'utf8').catch(() => '');
    if (arp.split('\n').some(row => {
      const [ip, , flags] = row.split(/\s+/);
      return ip === address && flags === '0x0';
    })) return new SshError('timeout');
  }
  return failure;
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
