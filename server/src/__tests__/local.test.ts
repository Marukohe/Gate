import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ClientChannel } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectSsh, execRemote, runShell } from '../ssh.js';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile, remoteFileStamp } from '../session-files.js';
import { toolEnvironment } from '../local.js';

const local = { host: 'localhost', port: 0, username: '', authType: 'local' as const };
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gate-local-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('local client', () => {
  it('runs commands without SSH and reports failures', async () => {
    const client = await connectSsh(local, AbortSignal.timeout(5000));
    try {
      expect(await execRemote(client, 'printf %s "$HOME"')).toBe(process.env.HOME);
      expect(await execRemote(client, 'cat', 5000, 'from stdin')).toBe('from stdin');
      await expect(execRemote(client, 'echo broken >&2; exit 3')).rejects.toThrow('broken');
      const result = await runShell(client, dir, 'pwd; echo err >&2; exit 4');
      expect(result).toMatchObject({ stdout: dir + '\n', stderr: 'err\n', exitCode: 4, timedOut: false });
      const slow = await runShell(client, dir, 'sleep 5', 200);
      expect(slow.timedOut).toBe(true);
    } finally { client.end(); }
  });

  it('keeps Gate credentials out of tool processes', async () => {
    process.env.GATE_TOKEN = 'secret';
    try { expect(toolEnvironment().GATE_TOKEN).toBeUndefined(); } finally { delete process.env.GATE_TOKEN; }
  });

  it('serves the file operations Gate uses over SFTP', async () => {
    await mkdir(join(dir, 'folder'));
    await writeFile(join(dir, 'a.txt'), 'hello');
    await symlink(join(dir, 'folder'), join(dir, 'link'));
    const client = await connectSsh(local, AbortSignal.timeout(5000));
    try {
      expect((await readRemoteFile(client, join(dir, 'a.txt'))).toString()).toBe('hello');
      await expect(readRemoteFile(client, join(dir, 'missing'))).rejects.toThrow('Cannot read file');
      expect(await remoteFileStamp(client, join(dir, 'missing'))).toBeNull();
      expect(await remoteFileStamp(client, join(dir, 'a.txt'))).toMatch(/^\d+:5$/);
      const listing = await listRemoteDirectory(client, dir);
      expect(listing.entries).toEqual([
        { name: 'folder', kind: 'directory', symlink: false, size: expect.any(Number) },
        { name: 'link', kind: 'directory', symlink: true, size: expect.any(Number) },
        { name: 'a.txt', kind: 'file', symlink: false, size: 5 },
      ]);
      expect(await listRemoteFolders(client, join(dir, 'link', '..'))).toMatchObject({ folders: ['folder', 'link'] });
      const uploaded = join(dir, 'upload.bin');
      await new Promise<void>((resolve, reject) => {
        client.sftp((error, sftp) => {
          if (error) { reject(error); return; }
          pipeline(createReadStream(join(dir, 'a.txt')), sftp.createWriteStream(uploaded, { mode: 0o600, flags: 'wx' }))
            .then(() => { sftp.end(); resolve(); }, (err) => { sftp.end(); reject(err); });
        });
      });
      expect(await readFile(uploaded, 'utf8')).toBe('hello');
      expect((await stat(uploaded)).mode & 0o777).toBe(0o600);
    } finally { client.end(); }
  });

  it('forwards Unix sockets and closes its channels with the connection', async () => {
    const path = join(dir, 'echo.sock');
    const server = createServer(socket => socket.pipe(socket));
    await new Promise<void>(resolve => server.listen(path, resolve));
    const client = await connectSsh(local, AbortSignal.timeout(5000));
    try {
      const stream = await new Promise<ClientChannel>((resolve, reject) =>
        client.openssh_forwardOutStreamLocal(path, (error, stream) => error ? reject(error) : resolve(stream)));
      const echoed = new Promise<string>(resolve => stream.once('data', (data: Buffer) => resolve(data.toString())));
      stream.write('ping');
      expect(await echoed).toBe('ping');
      stream.close();
      const channel = await new Promise<ClientChannel>((resolve, reject) =>
        client.exec('cat', (error, stream) => error ? reject(error) : resolve(stream)));
      const closed = new Promise(resolve => channel.once('close', resolve));
      client.end();
      await closed;
    } finally { client.end(); server.close(); }
  });

  it.runIf('Bun' in globalThis)('ends a terminal in its own group with its helpers, on request, on exit and with the connection', async () => {
    const client = await connectSsh(local, AbortSignal.timeout(30_000));
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      for (const end of ['signal', 'exit', 'connection']) {
        const channel = await new Promise<ClientChannel>((resolve, reject) => client.exec('sleep 30 & echo "pids $! $$;"; read line',
          { pty: { cols: 80, rows: 24 }, ownGroup: true } as object, (error, stream) => error ? reject(error) : resolve(stream)));
        let output = '';
        channel.on('data', (data: Buffer) => { output += data.toString(); });
        const exited = new Promise(resolve => channel.once('close', resolve));
        await expect.poll(() => output).toMatch(/pids \d+ \d+;/);
        const pids = output.match(/\d+/g)!.map(Number);
        expect(pids.map(alive)).toEqual([true, true]);
        if (end === 'signal') channel.signal('TERM'); else if (end === 'exit') channel.write('\r'); else client.end();
        await exited;
        await expect.poll(() => pids.map(alive)).toEqual([false, false]);
      }
    } finally { client.end(); }
  });

  it.runIf('Bun' in globalThis)('runs a resizable terminal under Bun', async () => {
    const client = await connectSsh(local, AbortSignal.timeout(5000));
    try {
      const channel = await new Promise<ClientChannel>((resolve, reject) =>
        client.exec('stty size; read line; echo "got $line"; stty size', { pty: { term: 'xterm-256color', rows: 20, cols: 70, width: 0, height: 0 } },
          (error, stream) => error ? reject(error) : resolve(stream)));
      let output = '';
      channel.on('data', (data: Buffer) => { output += data.toString(); });
      const exited = new Promise(resolve => channel.once('close', resolve));
      await expect.poll(() => output).toContain('20 70');
      channel.setWindow(30, 90, 0, 0);
      channel.write('hello\r');
      await exited;
      expect(output).toContain('got hello');
      expect(output).toContain('30 90');
    } finally { client.end(); }
  });
});

describe('tool PATH', () => {
  it('merges PATH lists without duplicates or empty entries', async () => {
    const { mergePath } = await import('../agents/executable.js');
    expect(mergePath('/a:/b', undefined, '/b::/c', '')).toBe('/a:/b:/c');
  });
});
