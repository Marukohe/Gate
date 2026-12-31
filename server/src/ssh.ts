import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import type { Client, ClientChannel } from 'ssh2';
import type { ShellResult } from './types.js';
import { connectLocal } from './local.js';
import { keyFailure, sshConnectFailure, SshError } from './ssh-error.js';

export interface ConnectionSettings {
  host: string; port: number; username: string; authType: 'password' | 'privateKey' | 'local';
  password?: string; privateKeyPath?: string; passphrase?: string; executablePath?: string; codexPath?: string;
}
export const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function connectionKey(settings: ConnectionSettings, executable: string) {
  const { host, port, username, authType, password, privateKeyPath, passphrase } = settings;
  return JSON.stringify([host, port, username, authType,
    authType === 'password' ? password : [privateKeyPath, passphrase || ''], executable]);
}

export function shellCommand(cwd: string, command: string) {
  // Group the whole command so a failed cd cannot run a later pipeline/list in the wrong directory.
  return `"$SHELL" -lc ${quote(`cd -- ${quote(cwd)} && (\n${command}\n)`)}`;
}

export function runShell(ssh: Client, cwd: string, command: string, timeout = 60_000): Promise<ShellResult> {
  return new Promise((resolve) => {
    let channel: ClientChannel | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let remaining = 128_000;
    const result: ShellResult = { stdout: '', stderr: '', exitCode: null, timedOut: false, truncated: false };
    const finish = (error?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(cleanupTimer); ssh.off('close', lost);
      if (error) {
        result.error = error;
        // Only signal this command's channel, never the shared daemon or another session.
        try { channel?.signal('TERM'); } catch { /* The connection may already be closed. */ }
        channel?.close();
      }
      resolve(result);
    };
    const lost = () => finish('SSH connection lost. The command may still be running; check before running it again.');
    const timer = setTimeout(() => {
      result.timedOut = true;
      if (!channel) { finish(); return; }
      const close = () => { channel?.close(); finish(); };
      // Keep the stream available while the command's signal and exit traps run.
      cleanupTimer = setTimeout(close, 2_000);
      try { channel.signal('TERM'); } catch { close(); }
    }, timeout);
    ssh.once('close', lost);
    ssh.exec(shellCommand(cwd, command), (error, stream) => {
      if (error) { finish(error.message); return; }
      channel = stream;
      if (settled) { try { stream.signal('TERM'); } catch { /* Closed during setup. */ } stream.close(); return; }
      const append = (target: 'stdout' | 'stderr', chunk: string) => {
        if (settled || result.timedOut) return;
        result[target] += chunk.slice(0, remaining);
        if (chunk.length > remaining) result.truncated = true;
        remaining = Math.max(0, remaining - chunk.length);
      };
      stream.setEncoding('utf8'); stream.stderr.setEncoding('utf8');
      stream.on('data', (chunk: string) => append('stdout', chunk));
      stream.stderr.on('data', (chunk: string) => append('stderr', chunk));
      stream.on('error', (error: Error) => finish(`${error.message}. Check the command before running it again.`));
      stream.on('exit', (code: number | null, signal?: string) => {
        if (result.timedOut) return;
        result.exitCode = typeof code === 'number' ? code : null;
        if (signal) result.signal = signal;
      });
      stream.on('close', (code?: number | null, signal?: string) => {
        if (!result.timedOut) {
          if (result.exitCode === null && typeof code === 'number') result.exitCode = code;
          if (!result.signal && signal) result.signal = signal;
        }
        finish();
      });
      stream.end(); // One-shot commands have no interactive stdin or PTY.
    });
  });
}

export function projectPathsCommand(directories: string[]) {
  // Common Git directories identify linked worktrees without merging unrelated clones by name or URL.
  return `for directory in ${directories.map(quote).join(' ')}; do
    root="$directory"
    common=$(git -C "$directory" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common=''
    case "$common" in
      */.git) root="\${common%/.git}" ;;
      ?*) root=$(git -C "$directory" rev-parse --show-toplevel 2>/dev/null) || root="$directory" ;;
    esac
    printf '%s\\0' "$root"
  done`;
}

export function execRemote(ssh: Client, command: string, timeout = 20_000, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let channel: ClientChannel | undefined;
    let stdout = '', stderr = '', settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); ssh.off('close', lost);
      if (error) { channel?.close(); reject(error); } else resolve(stdout.trim());
    };
    const lost = () => done(new Error('SSH connection closed'));
    const timer = setTimeout(() => done(Object.assign(new Error('Remote command timed out'), { code: 'ETIMEDOUT' })), timeout);
    ssh.once('close', lost);
    ssh.exec(command, (error, stream) => {
      if (error) { done(error); return; }
      channel = stream;
      if (settled) { stream.close(); return; }
      stream.setEncoding('utf8'); stream.stderr.setEncoding('utf8');
      stream.on('data', (data: string) => { stdout += data; if (stdout.length > 1024 * 1024) done(new Error('Unexpected remote response size')); });
      stream.stderr.on('data', (data: string) => { stderr = (stderr + data).slice(-2000); });
      stream.on('error', done);
      stream.on('close', (code: number) => done(code === 0 ? undefined : new Error(stderr.trim() || `Remote command exited ${code}`)));
      stream.end(stdin);
    });
  });
}

function sshCredentials(settings: ConnectionSettings) {
  if (settings.authType === 'password') return { password: settings.password };
  const keyPath = settings.privateKeyPath?.replace(/^~(?=\/)/, homedir());
  if (!keyPath) throw new SshError('key_unreadable');
  try {
    return { privateKey: readFileSync(keyPath), passphrase: settings.passphrase || undefined };
  } catch (error) {
    throw new SshError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'key_not_found' : 'key_unreadable');
  }
}

export async function connectSsh(settings: ConnectionSettings, signal: AbortSignal): Promise<Client> {
  if (settings.authType === 'local') {
    if (signal.aborted) throw new Error('Connection canceled');
    const local = connectLocal();
    signal.addEventListener('abort', () => local.destroy(), { once: true });
    return local;
  }
  const { Client } = await import('ssh2');
  if (signal.aborted) throw new SshError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'other');
  const credentials = sshCredentials(settings);
  const ssh = new Client();
  // ssh2 treats non-SSH replies as a possible preamble. Observe only the identification
  // lines, and distinguish a reply without an SSH banner from a silent timeout.
  let started = performance.now();
  const sock = createConnection({ host: settings.host, port: settings.port });
  // Exclude DNS time when the host is a name. Literal addresses may start synchronously.
  sock.on('connectionAttempt', () => { started = performance.now(); });
  let header = '';
  const identify = (chunk: Buffer) => {
    header += chunk.subarray(0, 8192 - header.length).toString('latin1');
    if (/(^|\n)SSH-/.test(header)) {
      header = '';
      sock.off('data', identify);
    } else if (header.length >= 8192) sock.off('data', identify);
  };
  sock.pause().on('data', identify);
  const cancel = () => ssh.destroy();
  signal.addEventListener('abort', cancel, { once: true });
  ssh.once('close', () => signal.removeEventListener('abort', cancel));
  try {
    await new Promise<void>((resolve, reject) => {
      const lost = () => reject(new Error('SSH connection closed'));
      ssh.once('close', lost);
      ssh.on('error', reject);
      ssh.once('ready', () => { ssh.off('close', lost); ssh.setNoDelay(true); resolve(); });
      try {
        ssh.connect({ sock, host: settings.host, port: settings.port, username: settings.username, readyTimeout: 10_000,
          keepaliveInterval: 15_000, keepaliveCountMax: 3, ...credentials });
      } catch (error) { reject(keyFailure(error)); }
    });
    return ssh;
  } catch (error) {
    signal.removeEventListener('abort', cancel);
    sock.destroy();
    ssh.destroy();
    if (header && !signal.aborted) {
      // OpenSSH can refuse a connection before sending its identification string.
      const refused = /^(?:Not allowed at this time|Exceeded MaxStartups)\b/i.test(header);
      throw new SshError(refused ? 'other' : 'not_ssh');
    }
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw new SshError('timeout');
    throw await sshConnectFailure(error, performance.now() - started);
  }
}
