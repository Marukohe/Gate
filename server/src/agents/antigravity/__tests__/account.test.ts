import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientChannel } from 'ssh2';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectLocal } from '../../../local.js';
import type { Server } from '../../../types.js';
import type { AcpRpc } from '../../acp/connection.js';
import { codexAdapter } from '../../codex/index.js';
import { AgentService } from '../../service.js';
import { usageAccount } from '../../usage-account.js';
import { readAgyEmail } from '../account.js';
import { AgyService } from '../backend.js';

const EMAIL = 'mei@example.com', key = (email: string) => usageAccount('agy', [email]).key;
const quotas = (remaining: number) => JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: remaining }] }] } } });
const buckets = (usedPercent: number) => [{ id: 'Gemini Models', name: 'Gemini Models', windows: [{ durationMinutes: 10080, usedPercent }] }];
const server: Server = { id: 'agy', name: 'AGY', tool: 'agy', host: 'localhost', port: 22, username: 'user', authType: 'local', createdAt: 1 };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

let temporary: string, before: string | undefined, client: ReturnType<typeof connectLocal>;
let launches: { args: string[]; directory: string; pid?: number }[];
beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), 'gate-agy-test-'));
  before = process.env.TMPDIR; process.env.TMPDIR = temporary;
  client = connectLocal(); launches = [];
});
afterEach(() => {
  client.end();
  if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
  rmSync(temporary, { recursive: true, force: true });
});

/** A stand-in for agy that hands reports to the real status line command, as separate processes do. */
const agy = (body: (report: (data: object) => string) => string) => async (args: string[], directory: string) => {
  const launch: (typeof launches)[number] = { args, directory }; launches.push(launch);
  const { command } = JSON.parse(args[args.indexOf('--settings') + 1]).statusLine;
  const script = body((data) => `printf '%s' '${JSON.stringify(data)}' | ${command}\n`);
  const channel = await new Promise<ClientChannel>((resolve, reject) => client.exec(`echo $$; ${script}`, (error, stream) => error ? reject(error) : resolve(stream)));
  channel.once('data', (data: Buffer) => { launch.pid = Number.parseInt(data.toString(), 10); });
  return channel;
};
const signedIn = (email = EMAIL) => agy((report) => `${report({ agent_state: 'idle' })}${report({ email })}sleep 30`);
const cleaned = () => {
  expect(readdirSync(temporary)).toEqual([]);
  for (const { pid } of launches) if (pid) expect(alive(pid)).toBe(false);
};

it('reads the login from a private directory without input or the login in arguments, then removes everything', async () => {
  let modes: number[] = [];
  const open = signedIn();
  const { email, ended } = await readAgyEmail(async (args, directory) => {
    modes = [directory, join(directory, 'status')].map((path) => statSync(path).mode & 0o777);
    return open(args, directory);
  });
  expect(email).toBe(EMAIL);
  expect(modes).toEqual([0o700, 0o600]);
  expect(launches[0].args).toEqual(['--no-server', '--log-file', '/dev/null', '--settings', expect.any(String)]);
  expect(launches[0].args.join()).not.toContain('@');
  await ended;
  cleaned();
});

it('waits for a login that arrives after the first reports', async () => {
  const { email, ended } = await readAgyEmail(agy((report) => `${report({ email: '' })}sleep 0.4\n${report({ email: ` ${EMAIL} ` })}sleep 30`));
  expect(email).toBe(EMAIL);
  await ended; cleaned();
});

it.each([
  ['reports without an email', agy((report) => `${report({ version: '1.5.16' })}sleep 30`)],
  ['no report at all', agy(() => 'sleep 30')],
  ['a report that is not JSON', agy((report) => `${report({}).replace('{}', '{')}sleep 30`)],
])('gives up on %s', async (_name, open) => {
  const started = Date.now(), { email, ended } = await readAgyEmail(open, { timeout: 400 });
  expect(email).toBeUndefined();
  expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  await ended; cleaned();
});

it('stops waiting when agy exits early or cannot start', async () => {
  for (const open of [agy(() => 'echo "unknown flag: --settings" >&2; exit 2'), async () => { throw new Error('No terminal'); }]) {
    const started = Date.now(), { email, ended } = await readAgyEmail(open);
    expect(email).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3000);
    await ended; cleaned();
  }
});

it('kills a process that ignores the request to stop', async () => {
  const { email, ended } = await readAgyEmail(agy((report) => `trap '' TERM\n${report({ email: EMAIL })}while :; do sleep 0.1; done`), { grace: 300 });
  expect(email).toBe(EMAIL);
  expect(existsSync(launches[0].directory)).toBe(true);
  await ended; cleaned();
});

function backend(logins: (string | undefined)[], runTool = vi.fn(async () => quotas(0.75))) {
  const openTerminal = vi.fn((args: string[], directory: string) => {
    const email = logins.length > 1 ? logins.shift() : logins[0];
    return (email ? signedIn(email) : agy(() => 'exit 1'))(args, directory);
  });
  const peer = Object.assign(new EventEmitter(), { capabilities: {}, close: vi.fn(), request: vi.fn(async () => ({ sessions: [] })), runTool, openTerminal });
  return { service: new AgyService(async () => peer as unknown as AcpRpc), peer };
}

it('gives one key to spellings of the same email and keeps the limits when the login is unknown or changed', async () => {
  for (const [logins, account] of [
    [['Mei@Example.com'], { key: key(EMAIL), label: 'Mei@Example.com' }],
    [[EMAIL, 'MEI@example.com'], { key: key(EMAIL), label: EMAIL }],
    [[EMAIL, 'other@example.com'], undefined],
    [[EMAIL, undefined], undefined],
    [[undefined], undefined],
  ] as const) {
    const { service, peer } = backend([...logins]);
    service.sync([server]);
    expect(await service.accountUsage(server.id)).toEqual({ buckets: buckets(25), ...(account && { account }) });
    expect(peer.request).not.toHaveBeenCalled();
    service.close();
  }
  expect(key('other@example.com')).not.toBe(key(EMAIL));
  await vi.waitFor(cleaned, 5000);
});

it('shares one read, keeps the login private and drops it with the limits after a new sign-in', async () => {
  let release = () => {};
  const runTool = vi.fn(async () => quotas(0.75));
  const { service: native, peer } = backend([EMAIL], runTool);
  const service = new AgentService([{ ...codexAdapter, tool: { ...codexAdapter.tool, id: 'agy' }, createBackend: () => native }], 'agy');
  const events = vi.fn(), logs = (['log', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name));
  service.on('event', events);
  service.sync([server]);
  try {
    const read = { buckets: buckets(25), account: { key: key(EMAIL), label: EMAIL } };
    const both = await Promise.all([service.accountUsage('agy'), service.accountUsage('agy', { force: true })]);
    expect(both).toMatchObject([read, read]);
    expect(await service.accountUsage('agy')).toMatchObject(read);
    // Once before and once after the limits.
    expect([peer.openTerminal.mock.calls.length, runTool.mock.calls.length]).toEqual([2, 1]);

    // A sign-in during a read discards the old login together with its limits.
    runTool.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(quotas(0.5)); }));
    const late = service.accountUsage('agy', { force: true });
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(2), 5000);
    service.signedIn('agy');
    peer.openTerminal.mockImplementation((args, directory) => signedIn('new@example.com')(args, directory));
    runTool.mockResolvedValue(quotas(0.1));
    expect(await service.accountUsage('agy')).toMatchObject({ buckets: buckets(90), account: { key: key('new@example.com') } });
    release();
    await expect(late).rejects.toThrow('superseded');
    expect(await service.accountUsage('agy')).toMatchObject({ account: { key: key('new@example.com') } });

    runTool.mockRejectedValueOnce(new Error(`Not eligible: ${EMAIL}`));
    await expect(service.accountUsage('agy', { force: true })).rejects.toThrow('Could not read account limits from the remote Antigravity CLI.');
    const shown = JSON.stringify([service.monitor(), events.mock.calls, logs.map((log) => log.mock.calls)]);
    for (const secret of ['@example.com', key(EMAIL)]) expect(shown).not.toContain(secret);
  } finally { service.close(); logs.forEach((log) => log.mockRestore()); }
  await vi.waitFor(cleaned, 5000);
});

// Gate in a process of its own, with the real terminal. Closing the connection and exiting is what a normal stop does.
it.runIf('Bun' in globalThis).each([
  ['stops before the terminal has started', 'SIGTERM', 'opening'],
  ['stops while the login is being read', 'SIGTERM', 'reading'],
  ['stops while agy is ending', 'SIGTERM', 'ending'],
  ['is killed while the login is being read', 'SIGKILL', 'reading'],
  ['is killed while agy is ending', 'SIGKILL', 'ending'],
] as const)('leaves no login and no process behind when Gate %s', async (_name, signal, moment) => {
  const home = mkdtempSync(join(tmpdir(), '..', 'gate-agy-home-')), tool = join(home, 'agy'), pids = join(home, 'pids');
  const report = moment === 'ending' ? { email: EMAIL } : { email: '', note: EMAIL };
  writeFileSync(tool, `#!/bin/sh
case " $* " in *' --settings '*) ;; *)
  read -r request
  id=$(printf '%s' "$request" | sed 's/.*"id":\\([^,}]*\\).*/\\1/')
  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"list":{}}}}}\\n' "$id"
  while read -r request; do :; done; exit ;;
esac
echo $$ >> '${pids}'
${moment === 'ending' ? "trap 'sleep 1; exit' TERM" : ''}
printf '%s' '${JSON.stringify(report)}' | /bin/sh "$PWD/status"
while :; do sleep 0.1; done
`, { mode: 0o755 });
  writeFileSync(join(home, 'gate.ts'), `
import { connectAcp } from ${JSON.stringify(join(import.meta.dirname, '../../acp/connection.ts'))};
import { readAgyEmail } from ${JSON.stringify(join(import.meta.dirname, '../account.ts'))};
const settings = { authType: 'local', host: 'localhost', port: 22, username: 'user', executablePath: ${JSON.stringify(tool)} };
const rpc = await connectAcp(settings as never, AbortSignal.timeout(30_000), { executable: 'agy', args: ['acp'], name: 'agy' });
process.on('SIGTERM', () => { rpc.close(); process.exit(0); });
const read = readAgyEmail((...args) => { const opening = rpc.openTerminal!(...args); console.log('opening'); return opening; }, { timeout: 20_000, grace: 5_000 });
console.log(await read.then(({ email }) => email ? 'ending' : 'no login'));
setInterval(() => {}, 1000);
`);
  const gate = spawn(process.execPath, [join(home, 'gate.ts')], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let output = '';
    gate.stdout.on('data', (data: Buffer) => { output += data.toString(); });
    const files = () => readdirSync(temporary).flatMap((name) => readdirSync(join(temporary, name)));
    if (moment === 'reading') await expect.poll(files, { timeout: 15_000 }).toContain('status.json');
    else await expect.poll(() => output, { timeout: 15_000, interval: 5 }).toContain(moment);
    expect(readdirSync(temporary)).toHaveLength(1);
    const exited = new Promise((resolve) => gate.once('exit', resolve));
    gate.kill(signal);
    await exited;
    // A normal stop takes the login along at once. The helper notices a killed Gate long before the time limit.
    if (signal === 'SIGTERM') expect(files()).toEqual([]);
    await expect.poll(() => readdirSync(temporary), { timeout: 8000 }).toEqual([]);
    const started = existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [];
    if (moment !== 'opening') expect(started).toHaveLength(1);
    // The group includes the helper.
    await expect.poll(() => started.filter((pid) => alive(-pid)), { timeout: 8000 }).toEqual([]);
  } finally { gate.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); }
}, 60_000);
