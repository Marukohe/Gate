import { EventEmitter } from 'node:events';
import type { ClientChannel } from 'ssh2';
import { connectSsh, execRemote, quote, projectPathsCommand, runShell, type ConnectionSettings } from '../../ssh.js';
import WebSocket from 'ws';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile } from '../../session-files.js';
import { SignedOutError } from '../backend.js';
import { isRecord } from '../shared.js';
import { resolveTool, toolCommand } from '../executable.js';
import type { DirectoryListing, FolderListing, ShellResult } from '../../types.js';

export interface RpcMessage {
  id?: number | string; method?: string; params?: Record<string, any>;
  result?: any; error?: { code: number; message: string; data?: unknown };
}
export class CodexRpc extends EventEmitter {
  private sequence = 0;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> }>();
  constructor(private socket: WebSocket, private timeout = 30_000,
    readonly projectPaths: (directories: string[]) => Promise<string[]> = async (directories) => directories,
    readonly readFile: (path: string) => Promise<Buffer> = async () => { throw new Error('File access unavailable'); },
    readonly shell: (cwd: string, command: string) => Promise<ShellResult> = async () => { throw new Error('Shell unavailable'); },
    readonly listDirectory: (path: string) => Promise<Pick<DirectoryListing, 'entries' | 'truncated'>> = async () => { throw new Error('Directory access unavailable'); },
    readonly listFolders: (path: string) => Promise<FolderListing> = async () => { throw new Error('Folder access unavailable'); }) {
    super();
    socket.on('message', (data) => {
      let message: RpcMessage;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.method) { this.emit('event', message); return; }
      const request = this.pending.get(String(message.id));
      if (!request) return;
      clearTimeout(request.timer); this.pending.delete(String(message.id));
      if (message.error) {
        const { data, message: text } = message.error;
        request.reject(isRecord(data) && data.codexErrorInfo === 'unauthorized' ? new SignedOutError(text) : new Error(text));
      }
      else request.resolve(message.result);
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('Codex connection lost. Check the session before sending again.'));
      }
      this.pending.clear(); this.emit('disconnected');
    });
  }
  request<T = any>(method: string, params: object = {}, timeoutMs = this.timeout): Promise<T> {
    const id = `gate-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) { reject(new Error('Codex is disconnected')); return; }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex request timed out. Check the session before sending again.'));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
      });
    });
  }
  send(message: RpcMessage) {
    return new Promise<void>((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) { reject(new Error('Codex is disconnected')); return; }
      this.socket.send(JSON.stringify(message), (error) => error ? reject(error) : resolve());
    });
  }
  close() { this.socket.terminate(); }
}

// `daemon version` fails outright when the control socket is gone, for example after Codex updated its daemon
// package and the old process lost its socket. Treat that like a stopped daemon: `start` launches one only when
// none answers, so a working shared daemon is never restarted.
const unreachable = (message: string) => /failed to connect|No such file or directory|Connection refused|os error (2|61|111)\b/i.test(message);

export async function ensureCodexDaemon(run: (action: 'version' | 'start') => Promise<string>) {
  let info: { status?: string; socketPath?: unknown } | undefined;
  try { info = JSON.parse(await run('version')); }
  catch (error) {
    const message = (error as Error).message;
    if (/unrecognized subcommand.*daemon/.test(message)) {
      throw new Error('This Codex version does not support the shared backend. Update Codex on this server.');
    }
    if (!unreachable(message)) throw error;
  }
  if (info?.status !== 'running') {
    await run('start');
    info = JSON.parse(await run('version'));
  }
  if (info?.status !== 'running' || typeof info.socketPath !== 'string' || !info.socketPath.startsWith('/')) {
    throw new Error('Codex shared backend unavailable. Install a Codex version with app-server daemon support.');
  }
  return info as { status: 'running'; socketPath: string };
}

export async function connectCodex(settings: ConnectionSettings, signal: AbortSignal): Promise<CodexRpc> {
  const ssh = await connectSsh(settings, signal);
  try {
    const executable = await resolveTool(ssh, settings.executablePath || settings.codexPath || 'codex');
    const info = await ensureCodexDaemon((action) => execRemote(ssh, toolCommand(executable, ['app-server', 'daemon', action])));
    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Codex socket connection timed out')), 10_000);
      ssh.openssh_forwardOutStreamLocal(info.socketPath, (error, channel) => {
        clearTimeout(timer); if (error) reject(error); else resolve(channel);
      });
    });
    // SSH carries the Unix socket; there is no public Codex port or Gate runtime on the remote host.
    const socket = new WebSocket('ws://localhost/', { createConnection: () => channel as any,
      handshakeTimeout: 10_000, maxPayload: 32 * 1024 * 1024 });
    const rpc = new CodexRpc(socket, 30_000, async (directories) => {
      if (!directories.length) return [];
      const output = await execRemote(ssh, `sh -c ${quote(projectPathsCommand(directories))}`);
      const paths = output.split('\0');
      return directories.map((directory, i) => paths[i]?.startsWith('/') ? paths[i] : directory);
    }, (path) => readRemoteFile(ssh, path), (cwd, command) => runShell(ssh, cwd, command),
    (path) => listRemoteDirectory(ssh, path), (path) => listRemoteFolders(ssh, path));
    ssh.once('close', () => rpc.close());
    rpc.once('disconnected', () => ssh.end());
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve); socket.once('error', reject);
      socket.once('close', () => reject(new Error('Codex connection closed')));
    });
    await rpc.request('initialize', { clientInfo: { name: 'gate', version: '1.1.0' },
      capabilities: { experimentalApi: true } });
    await rpc.send({ method: 'initialized' });
    return rpc;
  } catch (error) { ssh.destroy(); throw error; }
}
