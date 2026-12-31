import { randomUUID } from 'node:crypto';
import type { ClientChannel } from 'ssh2';
import { WebSocket, type RawData } from 'ws';
import { connectSsh, quote } from '../ssh.js';
import { SshError } from '../ssh-error.js';
import type { SshErrorCode } from '../types.js';
import type { Database } from '../db.js';
import { ToolManager } from '../agents/installer.js';
import type { AgentService } from '../agents/service.js';
import type { Gateways } from '../gateways.js';

const bufferLimit = 1024 * 1024;
const frameSize = 32 * 1024;
const reconnectWindow = 60_000;

function size(cols: unknown, rows: unknown) {
  return typeof cols === 'number' && typeof rows === 'number' && Number.isInteger(cols) && Number.isInteger(rows) &&
    cols >= 2 && rows >= 2 && cols <= 500 && rows <= 500 ? { cols, rows } : undefined;
}

function send(socket: WebSocket, data: RawData | string, binary = false) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > bufferLimit) { socket.terminate(); return; }
  socket.send(data, { binary });
}

function fail(socket: WebSocket, message: string, errorCode?: SshErrorCode) {
  send(socket, JSON.stringify({ type: 'error', message, errorCode }));
  if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'Terminal error');
}

function relay(socket: WebSocket, peer: WebSocket) {
  socket.once('close', (code) => {
    if ((code === 1000 || code === 1008) && peer.readyState === WebSocket.OPEN) peer.close(1000, 'Terminal ended');
    else peer.terminate();
  });
  peer.on('message', (data, binary) => send(socket, data, binary));
  socket.on('message', (data, binary) => send(peer, data, binary));
  peer.on('error', () => {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'Could not reach the remote Gate terminal');
  });
  peer.on('close', (code, reason) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (code === 1000 || code === 1008 || code === 1011) socket.close(code, reason);
    else socket.close(1011, 'Remote Gate terminal disconnected');
  });
}

class TerminalSession {
  private socket?: WebSocket;
  private expiry?: NodeJS.Timeout;
  private ended = false;
  private offset = 0;
  private history = Buffer.alloc(bufferLimit);

  constructor(readonly id: string, readonly server: string, readonly thread: string, private cwd: string,
    private channel: Awaited<ReturnType<ToolManager['login']>>, private stop: AbortController, private onEnd: () => void) {
    let shellExited = false;
    let loginFailed = false;
    channel.once('exit', (code: number | null) => {
      shellExited = true;
      loginFailed = thread.startsWith('login:') && code !== 0;
    });
    channel.on('data', (data: Buffer) => this.output(data));
    channel.stderr.on('data', (data: Buffer) => this.output(data));
    channel.on('error', () => this.end('SSH terminal closed unexpectedly.'));
    channel.once('close', () => this.end(loginFailed ? 'Sign-in did not finish.' : shellExited ? undefined : 'SSH terminal connection was lost.'));
  }

  private output(data: Buffer) {
    if (this.ended) return;
    // Keep byte offsets across transports so the browser can resume without repeating VT sequences.
    const tail = data.subarray(Math.max(0, data.length - bufferLimit));
    const index = (this.offset + data.length - tail.length) % bufferLimit;
    const first = Math.min(tail.length, bufferLimit - index);
    tail.copy(this.history, index, 0, first);
    tail.copy(this.history, 0, first);
    this.offset += data.length;
    if (this.socket) {
      for (let start = 0; start < data.length; start += frameSize) send(this.socket, data.subarray(start, start + frameSize), true);
    }
  }

  attach(socket: WebSocket, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.offset) throw new Error('Invalid terminal output offset.');
    if (offset < this.offset - bufferLimit) throw new Error('This terminal fell too far behind to restore its screen.');
    if (socket.readyState !== WebSocket.OPEN) return;
    clearTimeout(this.expiry);
    const prior = this.socket;
    this.socket = socket;
    if (prior?.readyState === WebSocket.OPEN) prior.close(1000, 'Terminal reattached');
    send(socket, JSON.stringify({ type: 'ready', cwd: this.cwd, terminalId: this.id }));
    while (offset < this.offset && socket.readyState === WebSocket.OPEN) {
      const index = offset % bufferLimit;
      const length = Math.min(this.offset - offset, bufferLimit - index, frameSize);
      send(socket, Buffer.from(this.history.subarray(index, index + length)), true);
      offset += length;
    }
    socket.on('message', (data, binary) => {
      if (this.socket !== socket || this.ended) return;
      if (binary) {
        if (this.channel.writableLength > bufferLimit) this.end('Terminal input exceeded the connection buffer.');
        else if (Buffer.isBuffer(data)) this.channel.write(data);
        return;
      }
      try {
        const update = JSON.parse(data.toString());
        const next = update?.type === 'resize' ? size(update.cols, update.rows) : undefined;
        if (next) this.channel.setWindow(next.rows, next.cols, 0, 0);
      } catch { /* Ignore malformed control messages. */ }
    });
    socket.once('close', (code) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (code === 1000 || code === 1008) this.end();
      else {
        this.expiry = setTimeout(() => this.end(), reconnectWindow);
        this.expiry.unref();
      }
    });
  }

  end(error?: string) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.expiry);
    const socket = this.socket;
    this.socket = undefined;
    this.onEnd();
    if (socket) {
      if (error) fail(socket, error);
      else if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'Shell exited');
    }
    this.stop.abort();
  }
}

export class Terminals {
  private sessions = new Map<string, TerminalSession>();
  constructor(private db: Database, private agents: AgentService, private gateways: Gateways, private manager = new ToolManager(db, agents)) {}

  get busy() { return this.sessions.size > 0; }
  close() { for (const session of this.sessions.values()) session.end(); }

  async open(socket: WebSocket, query: URLSearchParams) {
    const serverId = query.get('server');
    const sessionId = query.get('session');
    const dimensions = size(Number(query.get('cols')), Number(query.get('rows')));
    const stop = new AbortController();
    const cancelSetup = () => stop.abort();
    socket.once('close', cancelSetup);
    try {
      if (!serverId || serverId.length > 260 || !sessionId || sessionId.length > 200 || !dimensions) {
        throw new Error('Invalid terminal request.');
      }
      const peer = this.gateways.terminal(serverId, query);
      if (peer) { relay(socket, peer); return; }

      const resume = query.get('resume');
      if (resume !== null) {
        const terminal = this.sessions.get(resume);
        if (!terminal || terminal.server !== serverId || terminal.thread !== sessionId) {
          throw new Error('The previous terminal is no longer available.');
        }
        socket.off('close', cancelSetup);
        terminal.attach(socket, Number(query.get('offset')));
        return;
      }

      const server = this.db.getServer(serverId);
      const login = server?.tool === 'ssh' && sessionId.startsWith('login:') ? sessionId.slice(6) : '';
      if (!server || (server.tool === 'ssh' && !login)) throw new Error('Server not found.');
      const cwd = login ? '/' : await this.agents.workingDirectory(serverId, sessionId);
      if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Session working directory is unavailable.');
      if (stop.signal.aborted || socket.readyState !== WebSocket.OPEN) return;
      // The PTY owns a separate SSH connection so closing it cannot stop the AI backend.
      const ssh = await connectSsh(server, stop.signal);
      const command = `sh -c ${quote('cd -- ' + quote(cwd) + ' && exec "${SHELL:-/bin/sh}" -il')}`;
      const channel = login ? await this.manager.login(ssh, server, login, dimensions, stop.signal) : await new Promise<ClientChannel>((resolve, reject) => {
        ssh.exec(command, { pty: { term: 'xterm-256color', ...dimensions } }, (error, stream) => error ? reject(error) : resolve(stream));
      });
      if (stop.signal.aborted || socket.readyState !== WebSocket.OPEN) { stop.abort(); return; }
      socket.off('close', cancelSetup);
      const id = randomUUID();
      const terminal = new TerminalSession(id, serverId, sessionId, cwd, channel, stop, () => this.sessions.delete(id));
      this.sessions.set(id, terminal);
      ssh.once('close', () => terminal.end('SSH connection was lost.'));
      terminal.attach(socket, 0);
    } catch (error) {
      fail(socket, (error as Error).message, error instanceof SshError ? error.errorCode : undefined);
      stop.abort();
    }
  }
}
