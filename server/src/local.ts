// A local stand-in for the parts of the ssh2 client Gate uses, so an account Gate runs tools on its own machine.
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, promises as fs, type Stats } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { Duplex, PassThrough } from 'node:stream';
import type { Client } from 'ssh2';

type Callback<T> = (error: Error | undefined, value: T) => void;
const processGroups = process.platform !== 'win32';
type Pty = { term?: string; rows?: number; cols?: number };
interface BunTerminal { write(data: string | Uint8Array): void; resize(cols: number, rows: number): void; close(): void }
interface BunProcess { pid: number; exited: Promise<number>; exitCode: number | null; signalCode: string | null; kill(signal?: string): void }
interface BunRuntime {
  Terminal: new (options: { cols: number; rows: number; data(terminal: unknown, data: Uint8Array): void }) => BunTerminal;
  spawn(command: string[], options: { cwd: string; env: NodeJS.ProcessEnv; terminal: BunTerminal; detached?: boolean }): BunProcess;
}

// Gate's own credentials and listener settings never reach tool processes.
export function toolEnvironment(extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of Object.keys(env)) if (name.startsWith('GATE_') || name === 'PORT' || name === 'HOST') delete env[name];
  return env;
}

class LocalChannel extends Duplex {
  readonly stderr = new PassThrough();
  private child?: ChildProcess;
  private terminal?: BunTerminal;
  private process?: BunProcess;
  private finished = false;

  constructor(private owner: LocalClient, command: string, pty?: Pty, private ownGroup = false) {
    super({ emitClose: false }); // SSH channels report the exit status on close.
    const shell = process.env.SHELL || '/bin/sh';
    const cwd = homedir();
    if (pty) this.startTerminal(shell, command, cwd, pty);
    else {
      // Like an SSH exec channel, each command has its own process group for scoped interrupts.
      const child = spawn(shell, ['-c', command], { cwd, env: toolEnvironment(), detached: processGroups, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      child.stdout!.on('data', (data: Buffer) => { if (!this.push(data)) child.stdout!.pause(); });
      child.stderr!.pipe(this.stderr);
      child.stdin!.on('error', () => {}); // A tool that exits early must not crash Gate through EPIPE.
      child.once('error', (error) => { this.stderr.end(error.message); this.finish(127, undefined); });
      child.once('close', (code, signal) => this.finish(code, signal ?? undefined));
    }
  }

  private startTerminal(shell: string, command: string, cwd: string, pty: Pty) {
    const bun = (globalThis as { Bun?: BunRuntime }).Bun;
    if (!bun?.Terminal) throw new Error('A local terminal requires the Bun runtime.');
    this.terminal = new bun.Terminal({ cols: pty.cols || 80, rows: pty.rows || 24, data: (_terminal, data) => this.push(Buffer.from(data)) });
    this.process = bun.spawn([shell, '-c', command], { cwd, env: toolEnvironment({ TERM: pty.term || 'xterm-256color' }), terminal: this.terminal, ...(this.ownGroup && { detached: true }) });
    // Let the final PTY output drain before reporting the exit.
    if (this.ownGroup) void this.process.exited.then(() => this.signalGroup('SIGKILL')); // Helpers it left behind.
    void this.process.exited.then(() => setTimeout(() => this.finish(this.process!.exitCode, this.process!.signalCode?.replace(/^SIG/, '')), 50));
  }

  private finish(code: number | null, signal?: string) {
    if (this.finished) return;
    this.finished = true;
    this.owner.release(this);
    this.emit('exit', code, signal);
    this.push(null);
    this.stderr.end();
    this.terminal?.close();
    setImmediate(() => this.emit('close', code, signal));
  }

  _read() { this.child?.stdout?.resume(); }
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    if (this.terminal) { this.terminal.write(chunk); done(); return; }
    if (!this.child?.stdin?.writable) { done(); return; }
    this.child.stdin.write(chunk, () => done());
  }
  _final(done: () => void) {
    if (this.child?.stdin?.writable) this.child.stdin.end(done); else done();
  }

  // Bun leaves a terminal process in Gate's own group unless it was started detached.
  private signalGroup(signal: NodeJS.Signals) {
    try { process.kill(-this.process!.pid, signal); } catch { /* Nobody is left. */ }
  }
  setWindow(rows: number, cols: number) { this.terminal?.resize(cols, rows); }
  signal(name: string) {
    const signal = ('SIG' + name.replace(/^SIG/, '')) as NodeJS.Signals;
    if (this.child?.pid && processGroups) process.kill(-this.child.pid, signal);
    else if (this.child) this.child.kill(signal);
    else if (this.ownGroup && this.process) this.signalGroup(signal);
    else this.process?.kill(signal);
  }
  // Closing a channel ends its stdio like SSH does; a non-terminal process decides for itself when to exit.
  close() {
    if (this.terminal) this.signal('HUP');
    else { this.child?.stdin?.destroy(); this.child?.stdout?.destroy(); this.child?.stderr?.destroy(); }
  }
}

const sftpError = (error: NodeJS.ErrnoException) => Object.assign(new Error(error.message), {
  code: error.code === 'ENOENT' ? 2 : error.code === 'EACCES' || error.code === 'EPERM' ? 3 : 4,
});
const attributes = (stat: Stats) => ({
  mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size,
  atime: Math.floor(stat.atimeMs / 1000), mtime: Math.floor(stat.mtimeMs / 1000),
  isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink(),
});

// Only the SFTP calls Gate makes, backed by the local file system.
class LocalSftp extends EventEmitter {
  private directories = new Map<string, { dir: import('node:fs').Dir; path: string }>();
  private next = 0;
  stat(path: string, done: Callback<ReturnType<typeof attributes>>) {
    fs.stat(path).then(stat => done(undefined, attributes(stat)), error => done(sftpError(error), undefined!));
  }
  realpath(path: string, done: Callback<string>) {
    fs.realpath(path === '.' ? homedir() : path).then(real => done(undefined, real), error => done(sftpError(error), undefined!));
  }
  opendir(path: string, done: Callback<Buffer>) {
    fs.opendir(path).then(dir => {
      const handle = Buffer.from(String(this.next++));
      this.directories.set(handle.toString(), { dir, path });
      done(undefined, handle);
    }, error => done(sftpError(error), undefined!));
  }
  readdir(handle: Buffer, done: Callback<unknown[] | null>) {
    const entry = this.directories.get(handle.toString());
    if (!entry) { done(Object.assign(new Error('Invalid handle'), { code: 4 }), null); return; }
    void (async () => {
      const names: string[] = [];
      for (let i = 0; i < 64; i++) {
        const dirent = await entry.dir.read();
        if (!dirent) break;
        names.push(dirent.name);
      }
      if (!names.length) {
        done(Object.assign(new Error('End of directory'), { code: 1 }), null);
        return;
      }
      const stats = await Promise.all(names.map((name) => fs.lstat(`${entry.path}/${name}`).catch(() => undefined)));
      const batch = [];
      for (let i = 0; i < names.length; i++) {
        const stat = stats[i];
        if (stat) batch.push({ filename: names[i], longname: names[i], attrs: attributes(stat) });
      }
      if (batch.length) done(undefined, batch);
      else done(Object.assign(new Error('End of directory'), { code: 1 }), null);
    })().catch(error => done(sftpError(error), null));
  }
  close(handle: Buffer, done: (error?: Error) => void) {
    const entry = this.directories.get(handle.toString());
    this.directories.delete(handle.toString());
    if (entry) entry.dir.close().then(() => done(), () => done()); else done();
  }
  createReadStream(path: string) { return createReadStream(path); }
  createWriteStream(path: string, options?: { mode?: number; flags?: string }) {
    return createWriteStream(path, { mode: options?.mode, flags: options?.flags });
  }
  mkdir(path: string, attrs: { mode?: number } | ((error?: Error) => void), done?: (error?: Error) => void) {
    const callback = typeof attrs === 'function' ? attrs : done!;
    const mode = typeof attrs === 'function' ? 0o700 : attrs?.mode ?? 0o700;
    fs.mkdir(path, { recursive: true, mode }).then(() => callback(), error => callback(sftpError(error)));
  }
  writeFile(path: string, data: Buffer | string, options: { mode?: number; flag?: string }, done: (error?: Error) => void) {
    fs.writeFile(path, data, { mode: options.mode, flag: options.flag }).then(() => done(), error => done(sftpError(error)));
  }
  end() {
    for (const { dir } of this.directories.values()) void dir.close().catch(() => {});
    this.directories.clear();
  }
}

export class LocalClient extends EventEmitter {
  private channels = new Set<LocalChannel>();
  private ended = false;
  exec(command: string, options: { pty?: Pty; ownGroup?: boolean } | ((error: Error | undefined, channel: LocalChannel) => void),
    callback?: (error: Error | undefined, channel: LocalChannel) => void) {
    const done = typeof options === 'function' ? options : callback!;
    const pty = typeof options === 'function' ? undefined : options.pty;
    const ownGroup = typeof options !== 'function' && options.ownGroup;
    if (this.ended) { setImmediate(() => done(new Error('Local connection closed'), undefined!)); return true; }
    try {
      const channel = new LocalChannel(this, command, pty, ownGroup);
      this.channels.add(channel);
      setImmediate(() => done(undefined, channel));
    } catch (error) { setImmediate(() => done(error as Error, undefined!)); }
    return true;
  }
  release(channel: LocalChannel) { this.channels.delete(channel); }
  sftp(done: (error: Error | undefined, sftp: LocalSftp) => void) {
    setImmediate(() => done(this.ended ? new Error('Local connection closed') : undefined, new LocalSftp()));
    return true;
  }
  openssh_forwardOutStreamLocal(path: string, done: (error: Error | undefined, stream: Duplex) => void) {
    const socket = connect(path);
    const ready = () => { socket.off('error', failed); done(undefined, Object.assign(socket, { close: () => socket.end() })); };
    const failed = (error: Error) => { socket.off('connect', ready); done(error, undefined!); };
    socket.once('connect', ready).once('error', failed);
    return true;
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    for (const channel of this.channels) channel.close();
    setImmediate(() => this.emit('close'));
  }
  destroy() { this.end(); }
}

export const connectLocal = () => new LocalClient() as unknown as Client;
