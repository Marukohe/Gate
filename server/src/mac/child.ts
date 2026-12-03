// The desktop child owns Gate's native session adapters across SSH reconnects.
import { createServer } from 'node:net';
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { platformKey } from '../node-release.js';
import { AcpRpc, initializeAcp } from '../agents/acp/rpc.js';
import { installPackage, latestRelease } from '../agents/install-package.js';
import { desktopTool } from './tools.js';
import type { AcpBackend } from '../agents/acp/backend.js';
import type { AgentBackend } from '../agents/backend.js';
import type { Server, ServerEvent } from '../types.js';
import { projectPathsCommand } from '../ssh.js';
import { version } from '../../../package.json';

const socketPath = process.argv[2];
const build = createHash('sha256').update(readFileSync(process.argv[1])).digest('hex');
let updateOwner: AcpRpc | undefined;
let activeCalls = 0;
let activeLogins = 0;
const exec = promisify(execFile);
const instances = new Map<string, AcpBackend>();
const methods = ['detail', 'workingDirectory', 'create', 'models', 'selectModel', 'accountUsage', 'input',
  'startTrackedTurn', 'turnProgress', 'interrupt', 'answer'] as const;

function openTool(tool: string, file: string, path: string) {
  const definition = desktopTool(tool);
  if (!definition || !file.startsWith('/') || file.includes('\0')) throw new Error('Invalid desktop tool');
  const key = JSON.stringify([tool, file]); // Shell startup may reorder PATH on reconnect.
  const existing = instances.get(key);
  if (existing) return existing;
  const connect = async () => {
    const env = { ...process.env, PATH: path };
    const child = spawn(file, definition.args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
    const rpc = new AcpRpc(stream, () => { stream.destroy(); child.kill(); }, async (dirs) => {
      if (!dirs.length) return [];
      const { stdout } = await exec('/bin/sh', ['-c', projectPathsCommand(dirs)], { env, timeout: 10000 });
      return stdout.split('\0').slice(0, dirs.length);
    }, undefined, undefined, undefined, undefined, async (args, timeout, options) => {
      const command = exec(options?.executable ?? file, args, { env, timeout: timeout ?? 20000, maxBuffer: 1024 * 1024 });
      command.child.stdin?.on('error', () => {}).end(options?.stdin);
      return (await command).stdout;
    });
    child.on('error', () => rpc.close('Could not start the desktop tool.'));
    child.once('close', () => rpc.close());
    try { return await initializeAcp(rpc, tool); } catch (error) { rpc.close(); throw error; }
  };
  const backend = definition.backend(connect);
  backend.sync([{ id: tool, tool, name: tool, executablePath: file, host: 'localhost', port: 22,
    username: '', authType: 'privateKey', createdAt: 0 } satisfies Server]);
  instances.set(key, backend);
  return backend;
}

process.umask(0o077);
// launchd runs one instance per job. Only remove a socket left by an earlier run.
const stale = lstatSync(socketPath, { throwIfNoEntry: false });
if (stale) {
  if (!stale.isSocket()) throw new Error('Desktop Gate socket path is occupied.');
  unlinkSync(socketPath);
}
const server = createServer((stream) => {
  const wire = new AcpRpc(stream);
  let login: ChildProcessWithoutNullStreams | undefined;
  let backend: ReturnType<typeof openTool> | undefined;
  let tool: string;
  const event = (params: ServerEvent) => { void wire.send({ method: 'event', params }).catch(() => {}); };
  wire.once('disconnected', () => {
    login?.kill();
    backend?.off('event', event);
    if (updateOwner === wire) updateOwner = undefined;
  });
  wire.on('event', async ({ id, method, params }) => {
    activeCalls++;
    try {
      let result;
      if (method === 'health') result = { protocol: 1, build, version, toolManagement: true };
      else if (updateOwner) throw new Error('Desktop Gate is restarting for an update.');
      else if (method === 'loginInput' && login) {
        login.stdin.write(Buffer.from(params.data, 'base64'));
        return;
      }
      else if (method === 'login' && !login) {
        const recipe = desktopTool(params.tool)?.adapter.installer;
        if (!recipe || !params.file.startsWith('/')) throw new Error('Unknown desktop login.');
        const env = { ...process.env, PATH: params.path, TERM: 'xterm-256color',
          LINES: String(params.rows), COLUMNS: String(params.cols) };
        login = spawn('/usr/bin/script', ['-q', '/dev/null', params.file, ...recipe.login], { env });
        activeLogins++;
        const output = (data: Buffer) => {
          void wire.send({ method: 'loginOutput', params: { data: data.toString('base64') } }).catch(() => {});
        };
        login.stdout.on('data', output);
        login.stderr.on('data', output);
        login.stdin.on('error', () => {});
        login.on('error', () => login?.kill());
        login.once('close', code => {
          activeLogins--;
          if (code === 0) {
            for (const instance of instances.values()) instance.signedIn(params.tool);
          }
          void wire.send({ method: 'loginExit', params: { code } }).catch(() => {});
        });
        result = true;
      }
      else if (method === 'installTool' || method === 'signedIn') {
        const adapter = desktopTool(params.tool)?.adapter;
        if (!adapter?.installer) throw new Error('Unknown desktop tool.');
        const recipe = adapter.installer;
        if (method === 'installTool') {
          const system = platformKey(process.platform, process.arch);
          const release = await latestRelease(recipe, system);
          result = await installPackage(async (script, timeout) => {
            const { stdout } = await exec('/bin/sh', ['-c', script], { timeout });
            return stdout.trim();
          }, system, adapter.tool, recipe, release, params.companion).catch(() => {
            throw new Error('Could not install the desktop tool.');
          });
        } else {
          if (!recipe.checkLogin) throw new Error('Login check unavailable.');
          result = await exec(params.file, recipe.checkLogin, {
            timeout: 10000, env: { ...process.env, PATH: params.path }
          }).then(() => true, () => false);
        }
      }
      else if (method === 'prepareUpdate') {
        if (activeLogins || activeCalls > 1 || [...instances.values()].some(instance => instance.hasActiveWork())) {
          throw new Error('Desktop Gate is busy. Retry after active turns and requests finish.');
        }
        updateOwner = wire;
        result = true;
      }
      else if (method === 'attach' && !backend) {
        tool = params.tool;
        backend = openTool(tool, params.file, params.path);
        backend.on('event', event);
        result = true;
      } else if (!backend) throw new Error('Attach a desktop tool first.');
      else if (method === 'monitor') {
        await backend.refresh(tool);
        result = backend.monitor().servers[0];
      }
      else if (methods.includes(method)) {
        const fn = (backend as AgentBackend)[method as typeof methods[number]] as ((id: string, ...args: unknown[]) => Promise<unknown>) | undefined;
        if (!fn && method === 'accountUsage') result = [];
        else if (!fn) throw new Error('Unsupported tool operation');
        else result = await fn.call(backend, tool, ...params.args.map((arg: unknown) => arg === null ? undefined : arg));
      } else throw new Error('Unsupported desktop request');
      await wire.send({ id, result: result ?? null });
    } catch (error) { await wire.send({ id, error: { code: -32603, message: (error as Error).message } }).catch(() => {}); }
    finally { activeCalls--; }
  });
});
server.listen(socketPath, () => chmodSync(socketPath, 0o600));
