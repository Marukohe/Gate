import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import type { Client, ClientChannel } from 'ssh2';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile, remoteFileStamp } from '../../session-files.js';
import { connectSsh, execRemote, projectPathsCommand, quote, runShell, type ConnectionSettings } from '../../ssh.js';
import { resolveTool, toolCommand, toolShell } from '../executable.js';
import { catalogCommand, readCatalog } from './catalog.js';

export class PiRpc extends EventEmitter {
  private sequence = 0;
  private buffer = '';
  private closed = false;
  private pending = new Map<string, { command: string; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly stream: Duplex, private readonly disconnect: () => void = () => { stream.destroy(); }) {
    super();
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while (!this.closed && (end = this.buffer.indexOf('\n')) >= 0) {
        if (end > 32 * 1024 * 1024) { this.close('Pi returned a record larger than 32 MB.'); break; }
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { this.close('Invalid RPC output from Pi.'); break; }
        if (message?.type !== 'response') { if (message?.type) this.emit('event', message); continue; }
        const request = this.pending.get(String(message.id));
        if (!request || message.command !== request.command) continue;
        clearTimeout(request.timer); this.pending.delete(String(message.id));
        if (message.success) request.resolve(message.data);
        else request.reject(new Error(typeof message.error === 'string' ? message.error : 'Pi rejected the command.'));
      }
      if (this.buffer.length > 32 * 1024 * 1024) this.close('Pi returned a record larger than 32 MB.');
    });
    stream.on('error', () => this.close());
    stream.on('close', () => this.close());
    stream.on('end', () => this.close());
  }

  request<T = any>(command: string, params: object = {}): Promise<T> {
    const id = `gate-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi RPC timed out. Check the session before sending again.'));
      }, 30_000);
      this.pending.set(id, { command, resolve, reject, timer });
      void this.send({ ...params, type: command, id }).catch((error) => { clearTimeout(timer); this.pending.delete(id); reject(error); });
    });
  }

  send(value: object) {
    if (this.closed) return Promise.reject(new Error('Pi RPC is disconnected.'));
    return new Promise<void>((resolve, reject) => this.stream.write(JSON.stringify(value) + '\n', (error) => error ? reject(error) : resolve()));
  }

  close(reason = 'Pi RPC connection lost. Check the session before sending again.') {
    if (this.closed) return;
    this.closed = true; this.buffer = '';
    for (const operation of this.pending.values()) { clearTimeout(operation.timer); operation.reject(new Error(reason)); }
    this.pending.clear(); this.disconnect(); this.emit('disconnected', reason);
  }
}

export class PiConnection extends EventEmitter {
  constructor(private readonly ssh: Client, private readonly executable: Awaited<ReturnType<typeof resolveTool>>) {
    super();
    ssh.once('close', () => this.emit('disconnected'));
  }
  async list() {
    const args = [this.executable.file, '--offline', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-prompt-templates', '--no-context-files', '--no-session', '--mode', 'rpc'];
    const script = catalogCommand(args.map(quote).join(' '));
    return readCatalog(await execRemote(this.ssh, toolShell(this.executable, script), 25_000));
  }
  async open(cwd: string, path?: string) {
    const command = toolCommand(this.executable, ['--mode', 'rpc', ...(path ? ['--session', path] : [])], cwd);
    const stream = await new Promise<ClientChannel>((resolve, reject) => this.ssh.exec(command, (error, channel) => error ? reject(error) : resolve(channel)));
    stream.stderr.resume();
    return new PiRpc(stream, () => { stream.end(); stream.close(); });
  }
  async projectPaths(directories: string[]) {
    if (!directories.length) return [];
    return (await execRemote(this.ssh, `sh -c ${quote(projectPathsCommand(directories))}`)).split('\0');
  }
  directory(path: string) { return listRemoteDirectory(this.ssh, path); }
  folders(path: string) { return listRemoteFolders(this.ssh, path); }
  file(path: string) { return readRemoteFile(this.ssh, path); }
  stamp(path: string) { return remoteFileStamp(this.ssh, path); }
  shell(cwd: string, command: string) { return runShell(this.ssh, cwd, command); }
  close() { this.ssh.end(); }
}

export async function connectPi(settings: ConnectionSettings, signal: AbortSignal) {
  const ssh = await connectSsh(settings, signal);
  try { return new PiConnection(ssh, await resolveTool(ssh, settings.executablePath || 'pi', 'node')); }
  catch (error) { ssh.destroy(); throw error; }
}
