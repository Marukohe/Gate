import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import type { ClientChannel } from 'ssh2';
import type { DirectoryListing, FolderListing, ShellResult } from '../../types.js';
import { SignedOutError } from '../backend.js';
import { isRecord } from '../shared.js';

export interface AcpCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean };
  sessionCapabilities?: { list?: unknown; fork?: unknown };
  [key: string]: unknown;
}
export type OpenTerminal = (args: string[], directory: string, seconds: number) => Promise<ClientChannel>;
export interface AcpMessage { jsonrpc?: string; id?: string | number; method?: string; params?: any; result?: any; error?: { code: number; message: string; data?: unknown } }

// One long-lived ACP stream per connection. A prompt can run indefinitely; writes are never retried.
export class AcpRpc extends EventEmitter {
  private sequence = 0;
  private buffer = '';
  private closed = false;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  capabilities: AcpCapabilities = {};
  /** Runs the tool briefly in a terminal of its own, in a temporary directory. Only where Gate runs on the same machine. */
  openTerminal?: OpenTerminal;
  constructor(private stream: Duplex, private disconnect: () => void = () => stream.destroy(),
    readonly projectPaths: (paths: string[]) => Promise<string[]> = async (paths) => paths,
    readonly readFile: (path: string, maxBytes?: number) => Promise<Buffer> = async () => { throw new Error('File access unavailable'); },
    readonly shell: (cwd: string, command: string) => Promise<ShellResult> = async () => { throw new Error('Shell unavailable'); },
    readonly listDirectory: (path: string) => Promise<Pick<DirectoryListing, 'entries' | 'truncated'>> = async () => { throw new Error('Directory access unavailable'); },
    readonly listFolders: (path: string) => Promise<FolderListing> = async () => { throw new Error('Folder access unavailable'); },
    readonly runTool: (args: string[], timeout?: number, options?: { executable: string; stdin: string; useToolDirectory?: boolean }) => Promise<string> =
      async () => { throw new Error('Tool command unavailable'); }) {
    super();
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      this.buffer += chunk;
      let offset = 0;
      let end: number;
      while (!this.closed && (end = this.buffer.indexOf('\n', offset)) >= 0) {
        if (end - offset > 32 * 1024 * 1024) { this.close('ACP message exceeds 32 MB'); break; }
        const line = this.buffer.slice(offset, end).trim();
        offset = end + 1;
        if (!line) continue;
        let message: AcpMessage;
        try { message = JSON.parse(line); } catch { this.close('Invalid JSON from the ACP agent'); break; }
        if (message.method) { this.emit('event', message); continue; }
        const pending = this.pending.get(String(message.id));
        if (!pending) continue;
        clearTimeout(pending.timer); this.pending.delete(String(message.id));
        if (message.error) pending.reject(message.error.code === -32000
          ? new SignedOutError(nativeError(message.error) || 'Sign in to the tool on this SSH server, then reconnect.')
          : new Error(nativeError(message.error)));
        else pending.resolve(message.result);
      }
      if (!this.closed) {
        if (offset > 0) this.buffer = offset === this.buffer.length ? '' : this.buffer.slice(offset);
        if (this.buffer.length > 32 * 1024 * 1024) this.close('ACP message exceeds 32 MB');
      }
    });
    stream.on('error', () => this.close());
    stream.on('close', () => this.close());
    stream.on('end', () => this.close());
  }
  request<T = any>(method: string, params: object = {}, timeout = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('ACP is disconnected'));
    const id = `gate-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id); reject(new Error('ACP request timed out. Check the session before sending again.'));
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      void this.send({ id, method, params }).catch((error) => { clearTimeout(timer); this.pending.delete(id); reject(error); });
    });
  }
  send(message: AcpMessage): Promise<void> {
    if (this.closed) return Promise.reject(new Error('ACP is disconnected'));
    return new Promise((resolve, reject) => this.stream.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n',
      (error) => error ? reject(error) : resolve()));
  }
  close(reason = 'ACP connection lost. Check the session before sending again.') {
    if (this.closed) return;
    this.closed = true; this.buffer = '';
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(reason)); }
    this.pending.clear(); this.disconnect(); this.emit('disconnected');
  }
}

export async function initializeAcp(rpc: AcpRpc, name: string) {
  const result = await rpc.request('initialize', { protocolVersion: 1, clientInfo: { name: 'gate', version: '1.1.0' }, clientCapabilities: {} });
  if (result.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version');
  rpc.capabilities = result.agentCapabilities ?? {};
  if (!rpc.capabilities.loadSession || !rpc.capabilities.sessionCapabilities?.list) {
    throw new Error(`Update ${name} on this server to a version that supports ACP session list and load.`);
  }
  return rpc;
}

// Generic JSON-RPC messages such as "Internal error" hide the native reason, which ACP agents put in data.details.
function nativeError(error: { message: string; data?: unknown }) {
  const details = isRecord(error.data) && typeof error.data.details === 'string' ? error.data.details.trim().slice(0, 1000) : '';
  return details ? `${error.message}: ${details}` : error.message;
}
