import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import express from 'express';
import type { Client } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accountBusy,
  deployAccountGate,
  inspectSocketOwner,
  launchMacAccountGate,
  parseSocketOwner,
  stopMacOrphanSocketOwner,
  verifiedListener,
  type AccountGate,
} from '../account/deploy.js';
import { AccountGates } from '../account/manager.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { connectLocal } from '../local.js';
import { version } from '../../../package.json';

const linuxTarget = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for condition.');
}

function buildTestServerSource(options: {
  mode: 'normal' | 'legacy' | 'crash' | 'wrong-release' | 'write-pid-then-exit' | 'unreachable';
  reportedRelease?: string;
  ignoreTerm?: boolean;
  instanceId?: string;
}) {
  if (options.mode === 'crash') {
    return `console.error('simulated broken build startup failure');\nprocess.exit(1);\n`;
  }
  const instanceId = JSON.stringify(options.instanceId ?? 'test-instance-1');
  const mode = JSON.stringify(options.mode);
  const reportedRelease = JSON.stringify(options.reportedRelease ?? '');
  const ignoreTerm = options.ignoreTerm ? 'true' : 'false';
  return `
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';

const socketPath = process.env.GATE_SOCKET;
const dataDir = process.env.GATE_DATA_DIR;
const pidFile = process.env.GATE_PID_FILE;
const tokenFile = join(dataDir, 'token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, 'test-token\\n', { mode: 0o600 });
const token = readFileSync(tokenFile, 'utf8').trim();

const stat = lstatSync(socketPath, { throwIfNoEntry: false });
if (stat) {
  if (!stat.isSocket()) { console.error('Gate socket path is occupied'); process.exit(1); }
  const live = await new Promise((resolve) => {
    const s = connect(socketPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (live) { console.error('Another Gate is already listening on ' + socketPath); process.exit(1); }
  unlinkSync(socketPath);
}

const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) { res.statusCode = 401; res.end('{}'); return; }
  if (req.url === '/api/gate') {
    if (${mode} === 'unreachable') { res.statusCode = 500; res.end('boom'); return; }
    const body = { protocol: 1, instanceId: ${instanceId} };
    if (${mode} === 'normal') {
      if (process.env.GATE_ACCOUNT_RELEASE) body.release = process.env.GATE_ACCOUNT_RELEASE;
      body.pid = process.pid;
    } else if (${mode} === 'wrong-release') {
      body.release = ${reportedRelease} || 'stale-release';
      body.pid = process.pid;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
    return;
  }
  if (req.url === '/api/monitor') {
    if (existsSync(join(dataDir, 'monitor-error'))) { res.statusCode = 500; res.end('monitor failed'); return; }
    const busy = existsSync(join(dataDir, process.env.GATE_TEST_BUSY_FILE || 'busy'));
    const compacting = existsSync(join(dataDir, 'compacting'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ servers: [{ ...(compacting ? { compacting: true } : {}), sessions: busy ? [{ state: 'running' }] : [] }] }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});

server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  if (pidFile) {
    const tmp = pidFile + '.' + process.pid + '.tmp';
    writeFileSync(tmp, String(process.pid) + '\\n', { mode: 0o600 });
    renameSync(tmp, pidFile);
  }
  if (${mode} === 'write-pid-then-exit') {
    console.error('exited immediately after writing pid file');
    server.close(() => process.exit(1));
    setTimeout(() => process.exit(1), 50).unref();
  }
});

process.on('SIGTERM', () => {
  if (${ignoreTerm}) return;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;
}

function writeTestRuntime(file: string) {
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "test-runtime 1.0.0"; exit 0; fi
if [ "$1" = "--smol" ]; then shift; fi
exec ${JSON.stringify(process.execPath)} "$@"
`;
  writeFileSync(file, script, { mode: 0o700 });
}

function packTestArchive(
  stagingParent: string,
  archiveDir: string,
  target: string,
  serverOptions: Parameters<typeof buildTestServerSource>[0],
  salt = '',
) {
  const stage = mkdtempSync(join(stagingParent, 'stage-'));
  mkdirSync(join(stage, 'server', 'dist'), { recursive: true });
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ type: 'module', version, salt }));
  writeTestRuntime(join(stage, 'runtime'));
  writeFileSync(join(stage, 'server', 'dist', 'index.js'), buildTestServerSource(serverOptions));
  mkdirSync(archiveDir, { recursive: true });
  const archivePath = join(archiveDir, `gate-bun-${target}.tar.gz`);
  execFileSync('tar', ['-czf', archivePath, '-C', stage, 'runtime', 'package.json', 'server']);
  const sha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  writeFileSync(join(archiveDir, `gate-bun-${target}.json`), JSON.stringify({ version, sha256 }));
  return { archivePath, sha256, release: sha256.slice(0, 16) };
}

function spawnReleaseProcess(
  root: string,
  releaseId: string,
  options: Parameters<typeof buildTestServerSource>[0],
  extraEnv?: Record<string, string>,
) {
  const relDir = join(root, 'releases', releaseId);
  const dataDir = join(root, 'data');
  const socket = join(root, 'gate.sock');
  mkdirSync(join(relDir, 'server', 'dist'), { recursive: true });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  writeFileSync(join(relDir, 'package.json'), JSON.stringify({ type: 'module', version }));
  writeTestRuntime(join(relDir, 'runtime'));
  writeFileSync(join(relDir, 'server', 'dist', 'index.js'), buildTestServerSource(options));
  writeFileSync(join(dataDir, 'token'), 'test-token\n', { mode: 0o600 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GATE_DATA_DIR: dataDir,
    GATE_SOCKET: socket,
    GATE_ACCOUNT: '1',
    ...(options.mode === 'normal' ? { GATE_ACCOUNT_RELEASE: releaseId } : {}),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [join(relDir, 'server', 'dist', 'index.js')], {
    env,
    stdio: 'ignore',
  });
  return { child, socket, dataDir, relDir };
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('parseSocketOwner', () => {
  it('distinguishes Linux strict listener checks from macOS lsof client filtering', () => {
    expect(parseSocketOwner('none\n', false)).toEqual({ state: 'none' });
    expect(parseSocketOwner('unknown\n', false)).toEqual({ state: 'unknown' });
    expect(parseSocketOwner('', false)).toEqual({ state: 'unknown' });
    expect(parseSocketOwner('gate 1234 abcdef1234567890\n', false)).toEqual({
      state: 'gate', pids: [1234], release: 'abcdef1234567890', launchdManaged: undefined,
    });
    // On Linux any unrelated listener blocks stopping.
    expect(parseSocketOwner('gate 1234 abcdef1234567890\nunrelated 9999\n', false)).toEqual({
      state: 'unrelated', pids: [9999],
    });
    // On macOS lsof includes connected clients (e.g. sshd); a verified Gate process still wins.
    expect(parseSocketOwner('unrelated 9999\ngate 1234 abcdef1234567890 launchd\n', true)).toEqual({
      state: 'gate', pids: [1234], release: 'abcdef1234567890', launchdManaged: true,
    });
    expect(parseSocketOwner('unrelated 9999\n', true)).toEqual({
      state: 'unrelated', pids: [9999],
    });
    expect(parseSocketOwner('gate 1234 abcdef1234567890\ngate 1235 0123456789abcdef\n', false)).toEqual({
      state: 'gate', pids: [1234, 1235], release: undefined, launchdManaged: undefined,
    });
    expect(parseSocketOwner('gate 1234 abcdef1234567890\ngate 1235 abcdef1234567890\n', false)).toEqual({
      state: 'gate', pids: [1234, 1235], release: undefined, launchdManaged: undefined,
    });
    expect(parseSocketOwner('gate 1234 abcdef1234567890\nunknown\n', false)).toEqual({
      state: 'unknown',
    });
    expect(parseSocketOwner('gate 6100 - launchd\n', true)).toEqual({
      state: 'gate', pids: [6100], release: undefined, launchdManaged: true,
    });
    expect(verifiedListener(parseSocketOwner('gate 6100 - launchd\n', true))).toBeUndefined();
    expect(parseSocketOwner('launchd 6100\n', true)).toEqual({
      state: 'unverified', pids: [6100],
    });
    expect(verifiedListener(parseSocketOwner('launchd 6100\n', true))).toBeUndefined();
    expect(parseSocketOwner('unrelated 55\nlaunchd 6100\n', true)).toEqual({
      state: 'unverified', pids: [6100],
    });
    expect(parseSocketOwner('gate 6101 oldmac1111111111\nlaunchd 6100\n', true)).toEqual({
      state: 'gate', pids: [6101], release: 'oldmac1111111111', launchdManaged: false, otherLaunchdPid: 6100,
    });
    expect(parseSocketOwner('unverified 6100\n', false)).toEqual({
      state: 'unverified', pids: [6100],
    });
    expect(verifiedListener(parseSocketOwner('unverified 6100\n', false))).toBeUndefined();
  });

  it('treats unreadable, incomplete, or compacting monitor states as busy', () => {
    expect(accountBusy(undefined)).toBe(true);
    expect(accountBusy({})).toBe(true);
    expect(accountBusy({ servers: [{} as { sessions?: { state?: string }[] }] })).toBe(true);
    expect(accountBusy({ servers: [{ sessions: [{}] }] })).toBe(true);
    expect(accountBusy({ servers: [{ sessions: [{ state: '' }] }] })).toBe(true);
    expect(accountBusy({ servers: [{ compacting: true, sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ sessions: [{ state: 'waiting' }] }] })).toBe(true);
    expect(accountBusy({ servers: [] })).toBe(false);
    expect(accountBusy({ servers: [{ sessions: [] }] })).toBe(false);
    expect(accountBusy({ servers: [{ sessions: [{ state: 'idle' }] }] })).toBe(false);
  });
});

describe('/api/gate release reporting', () => {
  it('reports release and pid only when running as an account Gate', async () => {
    const db = createDb(':memory:');
    const gateways = new Gateways(db, () => {});
    const app = express();
    app.use('/api', gateways.router());
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/gate`;
    try {
      vi.stubEnv('GATE_ACCOUNT', '');
      vi.stubEnv('GATE_ACCOUNT_RELEASE', '');
      const normal = await fetch(url).then((res) => res.json());
      expect(normal).toEqual({ protocol: 1, instanceId: db.instanceId });

      vi.stubEnv('GATE_ACCOUNT', '1');
      vi.stubEnv('GATE_ACCOUNT_RELEASE', '0123456789abcdef');
      const account = await fetch(url).then((res) => res.json());
      expect(account).toEqual({
        protocol: 1,
        instanceId: db.instanceId,
        pid: process.pid,
        release: '0123456789abcdef',
      });
    } finally {
      server.close();
      gateways.close();
      db.close();
    }
  });
});

describe.runIf(process.platform === 'linux')('deployAccountGate on Linux with real processes', () => {
  const createdDirs: string[] = [];
  const pidsToKill = new Set<number>();

  function makeSandbox() {
    const base = mkdtempSync(join(tmpdir(), 'gate-hu-'));
    createdDirs.push(base);
    const home = join(base, 'h');
    const archives = join(base, 'a');
    const cache = join(base, 'c');
    const root = join(home, '.gate', 'account-v1');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(archives, { recursive: true });
    mkdirSync(cache, { recursive: true });
    return { base, home, archives, cache, root };
  }

  function trackPidFile(root: string) {
    const pidPath = join(root, 'gate.pid');
    if (!existsSync(pidPath)) return;
    const pid = Number(readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) pidsToKill.add(pid);
  }

  afterEach(() => {
    for (const pid of pidsToKill) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
    }
    pidsToKill.clear();
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reproduces stale gate.pid + lying release record with a real legacy process and upgrades honestly', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    const { release: newRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2');
    const oldRelease = 'old1111111111111';
    const ancientRelease = 'anc0000000000000';
    mkdirSync(join(root, 'releases', ancientRelease), { recursive: true });

    const { child: oldProc, socket } = spawnReleaseProcess(root, oldRelease, { mode: 'legacy' });
    pidsToKill.add(oldProc.pid!);
    await waitUntil(() => existsSync(socket));

    // Create a guaranteed-dead PID (simulating the failed launch written to gate.pid on 12-27).
    const doomed = spawn('/bin/sh', ['-c', 'exit 0']);
    await new Promise<void>((resolve) => doomed.once('exit', () => resolve()));
    writeFileSync(join(root, 'gate.pid'), `${doomed.pid}\n`);
    // Lie in root/release as if an earlier broken update had already recorded newRelease.
    writeFileSync(join(root, 'release'), newRelease);

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      const deployed = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      trackPidFile(root);
      expect(deployed.release).toBe(newRelease);
      expect(deployed.restarted).toBe(true);
      expect(deployed.outdated).toBeUndefined();

      // Old legacy process must actually be gone.
      await waitUntil(() => !isAlive(oldProc.pid!));
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(newRelease);
      const newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).toBeGreaterThan(0);
      expect(newPid).not.toBe(oldProc.pid);
      expect(newPid).not.toBe(doomed.pid);
      expect(isAlive(newPid)).toBe(true);
      // Rollback point (actual previous release) is preserved; older release is pruned.
      expect(existsSync(join(root, 'releases', oldRelease))).toBe(true);
      expect(existsSync(join(root, 'releases', newRelease))).toBe(true);
      expect(existsSync(join(root, 'releases', ancientRelease))).toBe(false);
    } finally {
      trackPidFile(root);
      ssh.end();
    }
  }, 20_000);

  it('never kills an unrelated process when gate.pid points to it or is empty', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    const { release: newRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2-unrel');
    const oldRelease = 'old2222222222222';
    const { child: oldProc, socket } = spawnReleaseProcess(root, oldRelease, { mode: 'legacy' });
    pidsToKill.add(oldProc.pid!);
    await waitUntil(() => existsSync(socket));

    const bystander = spawn('/bin/sleep', ['60']);
    pidsToKill.add(bystander.pid!);
    writeFileSync(join(root, 'gate.pid'), `${bystander.pid}\n`);
    writeFileSync(join(root, 'release'), oldRelease);

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      const deployed = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      trackPidFile(root);
      expect(deployed.release).toBe(newRelease);
      await waitUntil(() => !isAlive(oldProc.pid!));
      // Unrelated process in gate.pid must remain alive!
      expect(isAlive(bystander.pid!)).toBe(true);

      // Empty gate.pid on a subsequent update also finds the real socket owner.
      const { release: thirdRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v3-empty');
      const secondPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      writeFileSync(join(root, 'gate.pid'), '');
      const third = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      trackPidFile(root);
      expect(third.release).toBe(thirdRelease);
      await waitUntil(() => !isAlive(secondPid));
      expect(isAlive(bystander.pid!)).toBe(true);
    } finally {
      trackPidFile(root);
      ssh.end();
    }
  }, 20_000);

  it('detects and self-corrects mismatched release & gate.pid on a busy legacy account Gate without restarting', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    const { release: newRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2-busy');
    const oldRelease = 'old3333333333333';
    const { child: oldProc, socket, dataDir } = spawnReleaseProcess(root, oldRelease, { mode: 'legacy' });
    pidsToKill.add(oldProc.pid!);
    await waitUntil(() => existsSync(socket));
    writeFileSync(join(dataDir, 'busy'), '1');
    writeFileSync(join(root, 'release'), newRelease);
    writeFileSync(join(root, 'gate.pid'), '999999\n');

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      const result = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      expect(result.outdated).toBe(true);
      expect(result.restarted).toBeUndefined();
      expect(result.release).toBe(oldRelease);
      // Still running and untouched, while disk metadata is self-corrected.
      expect(isAlive(oldProc.pid!)).toBe(true);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(oldRelease);
      expect(readFileSync(join(root, 'gate.pid'), 'utf8').trim()).toBe(String(oldProc.pid));
    } finally {
      ssh.end();
    }
  }, 15_000);

  it('refuses to stop an unrelated process listening on gate.sock and leaves it untouched', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2-foreign');
    const dataDir = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'token'), 'test-token\n', { mode: 0o600 });

    const foreignDir = join(base, 'foreign');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(foreignDir, 'server.js'), buildTestServerSource({ mode: 'legacy' }));
    // Spawn without GATE_ACCOUNT=1 and outside root/releases/.../server/dist/index.js.
    const foreign = spawn(process.execPath, [join(foreignDir, 'server.js')], {
      env: { ...process.env, GATE_DATA_DIR: dataDir, GATE_SOCKET: socket },
      stdio: 'ignore',
    });
    pidsToKill.add(foreign.pid!);
    await waitUntil(() => existsSync(socket));
    writeFileSync(join(root, 'release'), 'old4444444444444');
    writeFileSync(join(root, 'gate.pid'), `${foreign.pid}\n`);

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      await expect(deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } }))
        .rejects.toThrow(/Refusing to stop unrelated process/);
      expect(isAlive(foreign.pid!)).toBe(true);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe('old4444444444444');
      expect(readFileSync(join(root, 'gate.pid'), 'utf8').trim()).toBe(String(foreign.pid));
    } finally {
      ssh.end();
    }
  }, 15_000);

  it('keeps release and gate.pid intact when old process refuses to stop or new build fails to start', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2-stuck');
    const oldRelease = 'old5555555555555';
    const { child: stuckProc, socket } = spawnReleaseProcess(root, oldRelease, { mode: 'legacy', ignoreTerm: true });
    pidsToKill.add(stuckProc.pid!);
    await waitUntil(() => existsSync(socket));
    writeFileSync(join(root, 'release'), oldRelease);
    writeFileSync(join(root, 'gate.pid'), `${stuckProc.pid}\n`);

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      await expect(deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' }, stopTimeoutMs: 750 }))
        .rejects.toThrow(/did not stop/);
      expect(isAlive(stuckProc.pid!)).toBe(true);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(oldRelease);
      expect(readFileSync(join(root, 'gate.pid'), 'utf8').trim()).toBe(String(stuckProc.pid));
    } finally {
      ssh.end();
      process.kill(stuckProc.pid!, 'SIGKILL');
      await waitUntil(() => !isAlive(stuckProc.pid!));
    }

    // Now test a crashing new build: release and gate.pid must not be overwritten with failed values.
    const sb2 = makeSandbox();
    packTestArchive(sb2.base, sb2.archives, linuxTarget, { mode: 'crash' }, 'v2-crash');
    const old2 = 'old6666666666666';
    const { child: cleanOld, socket: sock2 } = spawnReleaseProcess(sb2.root, old2, { mode: 'legacy' });
    pidsToKill.add(cleanOld.pid!);
    await waitUntil(() => existsSync(sock2));
    writeFileSync(join(sb2.root, 'release'), old2);
    writeFileSync(join(sb2.root, 'gate.pid'), `${cleanOld.pid}\n`);

    vi.stubEnv('HOME', sb2.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb2.archives);
    const ssh2 = connectLocal();
    try {
      await expect(deployAccountGate(ssh2, { cacheDir: sb2.cache, known: { token: 'test-token' }, startupTimeoutMs: 750 }))
        .rejects.toThrow(/did not start/);
      expect(readFileSync(join(sb2.root, 'release'), 'utf8').trim()).toBe(old2);
      expect(readFileSync(join(sb2.root, 'gate.pid'), 'utf8').trim()).toBe(String(cleanOld.pid));
      expect(existsSync(join(sb2.root, 'releases', old2))).toBe(true);
    } finally {
      ssh2.end();
    }

    // Now test a build whose /api/gate responds with the wrong release (simulating an old server still answering):
    // official release and gate.pid must remain untouched, and a subsequent retry with a good build recovers.
    const sb3 = makeSandbox();
    const { release: expected3 } = packTestArchive(sb3.base, sb3.archives, linuxTarget, { mode: 'wrong-release', reportedRelease: 'old7777777777777' }, 'v2-wrong');
    writeFileSync(join(sb3.root, 'release'), 'old7777777777777');
    writeFileSync(join(sb3.root, 'gate.pid'), '77777\n');
    vi.stubEnv('HOME', sb3.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb3.archives);
    const ssh3 = connectLocal();
    try {
      await expect(deployAccountGate(ssh3, { cacheDir: sb3.cache, startupTimeoutMs: 750 }))
        .rejects.toThrow(new RegExp(`instead of ${expected3}`));
      expect(readFileSync(join(sb3.root, 'release'), 'utf8').trim()).toBe('old7777777777777');
      expect(readFileSync(join(sb3.root, 'gate.pid'), 'utf8').trim()).toBe('77777');
      expect(existsSync(join(sb3.root, 'gate.pid.next'))).toBe(false);

      // Retry with a valid build stops the wrong-release live process and recovers cleanly.
      const { release: good3 } = packTestArchive(sb3.base, sb3.archives, linuxTarget, { mode: 'normal' }, 'v3-good');
      const recovered = await deployAccountGate(ssh3, { cacheDir: sb3.cache });
      trackPidFile(sb3.root);
      expect(recovered.release).toBe(good3);
      expect(readFileSync(join(sb3.root, 'release'), 'utf8').trim()).toBe(good3);
      const newPid3 = Number(readFileSync(join(sb3.root, 'gate.pid'), 'utf8').trim());
      expect(isAlive(newPid3)).toBe(true);
    } finally {
      trackPidFile(sb3.root);
      ssh3.end();
    }
  }, 25_000);

  it('reproduces write-pid-then-exit: preserves official gate.pid & release and recovers on retry', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    packTestArchive(base, archives, linuxTarget, { mode: 'write-pid-then-exit' }, 'v2-exit-after-pid');
    const oldRelease = 'old8888888888888';
    const { child: oldProc, socket } = spawnReleaseProcess(root, oldRelease, { mode: 'legacy' });
    pidsToKill.add(oldProc.pid!);
    await waitUntil(() => existsSync(socket));
    writeFileSync(join(root, 'release'), oldRelease);
    writeFileSync(join(root, 'gate.pid'), `${oldProc.pid}\n`);

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      await expect(deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' }, startupTimeoutMs: 900 }))
        .rejects.toThrow(/did not start/);
      // Even though the new process wrote GATE_PID_FILE before exiting, official gate.pid and release stayed intact!
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(oldRelease);
      expect(readFileSync(join(root, 'gate.pid'), 'utf8').trim()).toBe(String(oldProc.pid));
      expect(existsSync(join(root, 'gate.pid.next'))).toBe(false);

      // Next retry with a healthy build recovers cleanly (even if a stale socket remained).
      const { release: goodRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v3-recover');
      const recovered = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      trackPidFile(root);
      expect(recovered.release).toBe(goodRelease);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(goodRelease);
      const livePid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(livePid).not.toBe(oldProc.pid);
      expect(isAlive(livePid)).toBe(true);
    } finally {
      trackPidFile(root);
      ssh.end();
    }
  }, 20_000);

  it('refuses to stop or restart an unreachable live Gate on Linux, treats compacting/unreadable monitor as busy, and auto-starts when stopped', async () => {
    // 1. Live account Gate whose /api/gate returns 500 (unreachable): must not be stopped or overwritten.
    const sb1 = makeSandbox();
    packTestArchive(sb1.base, sb1.archives, linuxTarget, { mode: 'normal' }, 'v2-unreach');
    const old1 = 'old9999999999991';
    const { child: unreachProc, socket: sock1 } = spawnReleaseProcess(sb1.root, old1, { mode: 'unreachable' });
    pidsToKill.add(unreachProc.pid!);
    await waitUntil(() => existsSync(sock1));
    writeFileSync(join(sb1.root, 'release'), old1);
    writeFileSync(join(sb1.root, 'gate.pid'), `${unreachProc.pid}\n`);

    vi.stubEnv('HOME', sb1.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb1.archives);
    const ssh1 = connectLocal();
    try {
      await expect(deployAccountGate(ssh1, { cacheDir: sb1.cache, known: { token: 'test-token' } }))
        .rejects.toThrow(/is running on .* did not respond/);
      expect(isAlive(unreachProc.pid!)).toBe(true);
      expect(readFileSync(join(sb1.root, 'release'), 'utf8').trim()).toBe(old1);
      expect(readFileSync(join(sb1.root, 'gate.pid'), 'utf8').trim()).toBe(String(unreachProc.pid));
    } finally {
      ssh1.end();
    }

    // 2. Busy via compacting flag AND via unreadable /api/monitor (500): treated as busy, never restarted.
    const sb2 = makeSandbox();
    packTestArchive(sb2.base, sb2.archives, linuxTarget, { mode: 'normal' }, 'v2-monerr');
    const old2 = 'old9999999999992';
    const { child: busyProc, socket: sock2, dataDir: data2 } = spawnReleaseProcess(sb2.root, old2, { mode: 'legacy' });
    pidsToKill.add(busyProc.pid!);
    await waitUntil(() => existsSync(sock2));
    writeFileSync(join(sb2.root, 'release'), old2);
    writeFileSync(join(sb2.root, 'gate.pid'), `${busyProc.pid}\n`);
    writeFileSync(join(data2, 'compacting'), '1');

    vi.stubEnv('HOME', sb2.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb2.archives);
    const ssh2 = connectLocal();
    try {
      const compactRes = await deployAccountGate(ssh2, { cacheDir: sb2.cache, known: { token: 'test-token' } });
      expect(compactRes.outdated).toBe(true);
      expect(isAlive(busyProc.pid!)).toBe(true);

      rmSync(join(data2, 'compacting'));
      writeFileSync(join(data2, 'monitor-error'), '1');
      const errRes = await deployAccountGate(ssh2, { cacheDir: sb2.cache, known: { token: 'test-token' } });
      expect(errRes.outdated).toBe(true);
      expect(isAlive(busyProc.pid!)).toBe(true);
    } finally {
      ssh2.end();
    }

    // 3. Stopped with a stale dead socket left behind on disk: inspect sees none -> auto-starts cleanly.
    const sb3 = makeSandbox();
    const { release: freshRel } = packTestArchive(sb3.base, sb3.archives, linuxTarget, { mode: 'normal' }, 'v2-stale-sock');
    const { child: killedProc, socket: sock3 } = spawnReleaseProcess(sb3.root, 'old9999999999993', { mode: 'legacy' });
    await waitUntil(() => existsSync(sock3));
    process.kill(killedProc.pid!, 'SIGKILL');
    await waitUntil(() => !isAlive(killedProc.pid!));
    expect(existsSync(sock3)).toBe(true); // Stale socket file remains on disk.

    vi.stubEnv('HOME', sb3.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb3.archives);
    const ssh3 = connectLocal();
    try {
      const started = await deployAccountGate(ssh3, { cacheDir: sb3.cache, known: { token: 'test-token' } });
      trackPidFile(sb3.root);
      expect(started.release).toBe(freshRel);
      expect(started.restarted).toBe(true);
      expect(readFileSync(join(sb3.root, 'release'), 'utf8').trim()).toBe(freshRel);
      expect(isAlive(Number(readFileSync(join(sb3.root, 'gate.pid'), 'utf8').trim()))).toBe(true);
    } finally {
      trackPidFile(sb3.root);
      ssh3.end();
    }
  }, 20_000);

  it('self-corrects stale disk release and gate.pid without restarting when already on the target release', async () => {
    const { base, home, archives, cache, root } = makeSandbox();
    const { release: targetRelease } = packTestArchive(base, archives, linuxTarget, { mode: 'normal' }, 'v2-same');
    const { child: runningProc, socket } = spawnReleaseProcess(root, targetRelease, { mode: 'normal' });
    pidsToKill.add(runningProc.pid!);
    await waitUntil(() => existsSync(socket));
    writeFileSync(join(root, 'release'), 'stale00000000000');
    writeFileSync(join(root, 'gate.pid'), '');

    vi.stubEnv('HOME', home);
    vi.stubEnv('GATE_STANDALONE_DIR', archives);
    const ssh = connectLocal();
    try {
      const result = await deployAccountGate(ssh, { cacheDir: cache, known: { token: 'test-token' } });
      expect(result.release).toBe(targetRelease);
      expect(result.restarted).toBeUndefined();
      expect(isAlive(runningProc.pid!)).toBe(true);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(targetRelease);
      expect(readFileSync(join(root, 'gate.pid'), 'utf8').trim()).toBe(String(runningProc.pid));
    } finally {
      ssh.end();
    }
  }, 15_000);

  it('reuses and starts legacy target builds that omit release in /api/gate by verifying the listening process', async () => {
    // 1. Target legacy build already running (even with stale disk release & gate.pid): two consecutive deploys reuse same PID.
    const sb1 = makeSandbox();
    const { release: legacyTarget } = packTestArchive(sb1.base, sb1.archives, linuxTarget, { mode: 'legacy' }, 'v-legacy-already');
    const { child: alreadyRunning, socket: sock1 } = spawnReleaseProcess(sb1.root, legacyTarget, { mode: 'legacy' });
    pidsToKill.add(alreadyRunning.pid!);
    await waitUntil(() => existsSync(sock1));
    writeFileSync(join(sb1.root, 'release'), 'wrong00000000000');
    writeFileSync(join(sb1.root, 'gate.pid'), '999999\n');

    vi.stubEnv('HOME', sb1.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb1.archives);
    const ssh1 = connectLocal();
    try {
      const first = await deployAccountGate(ssh1, { cacheDir: sb1.cache, known: { token: 'test-token' } });
      expect(first.release).toBe(legacyTarget);
      expect(first.restarted).toBeUndefined();
      expect(first.outdated).toBeUndefined();
      expect(isAlive(alreadyRunning.pid!)).toBe(true);
      expect(readFileSync(join(sb1.root, 'release'), 'utf8').trim()).toBe(legacyTarget);
      expect(readFileSync(join(sb1.root, 'gate.pid'), 'utf8').trim()).toBe(String(alreadyRunning.pid));

      const second = await deployAccountGate(ssh1, { cacheDir: sb1.cache, known: { token: 'test-token' } });
      expect(second.release).toBe(legacyTarget);
      expect(second.restarted).toBeUndefined();
      expect(isAlive(alreadyRunning.pid!)).toBe(true);
      expect(readFileSync(join(sb1.root, 'gate.pid'), 'utf8').trim()).toBe(String(alreadyRunning.pid));
    } finally {
      ssh1.end();
    }

    // 2. First start from stopped state with a legacy build that omits release, followed by direct reuse.
    const sb2 = makeSandbox();
    const { release: freshLegacy } = packTestArchive(sb2.base, sb2.archives, linuxTarget, { mode: 'legacy' }, 'v-legacy-fresh');
    vi.stubEnv('HOME', sb2.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb2.archives);
    const ssh2 = connectLocal();
    try {
      const started = await deployAccountGate(ssh2, { cacheDir: sb2.cache });
      trackPidFile(sb2.root);
      expect(started.release).toBe(freshLegacy);
      expect(started.restarted).toBe(true);
      const startedPid = Number(readFileSync(join(sb2.root, 'gate.pid'), 'utf8').trim());
      expect(startedPid).toBeGreaterThan(0);
      expect(isAlive(startedPid)).toBe(true);
      expect(readFileSync(join(sb2.root, 'release'), 'utf8').trim()).toBe(freshLegacy);

      const reused = await deployAccountGate(ssh2, { cacheDir: sb2.cache, known: { token: started.token } });
      expect(reused.release).toBe(freshLegacy);
      expect(reused.restarted).toBeUndefined();
      expect(Number(readFileSync(join(sb2.root, 'gate.pid'), 'utf8').trim())).toBe(startedPid);
      expect(isAlive(startedPid)).toBe(true);
    } finally {
      trackPidFile(sb2.root);
      ssh2.end();
    }

    // 3. Different older legacy build: untouched when busy, updated cleanly when idle (even to a legacy target build).
    const sb3 = makeSandbox();
    const { release: targetLegacy3 } = packTestArchive(sb3.base, sb3.archives, linuxTarget, { mode: 'legacy' }, 'v-legacy-upgrade');
    const olderLegacy = 'oldlegacy1111111';
    const { child: oldProc, socket: sock3, dataDir: data3 } = spawnReleaseProcess(sb3.root, olderLegacy, { mode: 'legacy' });
    pidsToKill.add(oldProc.pid!);
    await waitUntil(() => existsSync(sock3));
    writeFileSync(join(data3, 'busy'), '1');
    writeFileSync(join(sb3.root, 'release'), targetLegacy3); // Lying disk release must NOT fool it.
    writeFileSync(join(sb3.root, 'gate.pid'), '888888\n');

    vi.stubEnv('HOME', sb3.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb3.archives);
    const ssh3 = connectLocal();
    try {
      const whileBusy = await deployAccountGate(ssh3, { cacheDir: sb3.cache, known: { token: 'test-token' } });
      expect(whileBusy.outdated).toBe(true);
      expect(whileBusy.release).toBe(olderLegacy);
      expect(isAlive(oldProc.pid!)).toBe(true);
      expect(readFileSync(join(sb3.root, 'release'), 'utf8').trim()).toBe(olderLegacy);
      expect(readFileSync(join(sb3.root, 'gate.pid'), 'utf8').trim()).toBe(String(oldProc.pid));

      rmSync(join(data3, 'busy'));
      const upgraded = await deployAccountGate(ssh3, { cacheDir: sb3.cache, known: { token: 'test-token' } });
      trackPidFile(sb3.root);
      expect(upgraded.release).toBe(targetLegacy3);
      expect(upgraded.restarted).toBe(true);
      await waitUntil(() => !isAlive(oldProc.pid!));
      const newPid = Number(readFileSync(join(sb3.root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldProc.pid);
      expect(isAlive(newPid)).toBe(true);
      expect(readFileSync(join(sb3.root, 'release'), 'utf8').trim()).toBe(targetLegacy3);
    } finally {
      trackPidFile(sb3.root);
      ssh3.end();
    }
  }, 25_000);

  it('does not confuse a renamed target-release socket for a different legacy process listening on gate.sock', async () => {
    const sb = makeSandbox();
    const { release: targetA } = packTestArchive(sb.base, sb.archives, linuxTarget, { mode: 'legacy', instanceId: 'inst-target-A' }, 'renamed-target-A');
    const otherB = 'legacyotherbbbbb';

    // Start target release A on gate.sock, then rename gate.sock while keeping A alive,
    // and start a different legacy release B on the original gate.sock path with gate.pid still pointing to A.
    const { child: procA } = spawnReleaseProcess(sb.root, targetA, { mode: 'legacy', instanceId: 'inst-target-A' });
    pidsToKill.add(procA.pid!);
    await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
    const pidA = procA.pid!;
    renameSync(join(sb.root, 'gate.sock'), join(sb.root, 'gate.sock.old'));

    const { child: procB } = spawnReleaseProcess(sb.root, otherB, { mode: 'legacy', instanceId: 'inst-other-B' });
    pidsToKill.add(procB.pid!);
    await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
    // Point gate.pid to stale pidA and release to otherB (simulating stale pid file pointing to A).
    writeFileSync(join(sb.root, 'gate.pid'), `${pidA}\n`);
    writeFileSync(join(sb.root, 'release'), otherB);

    vi.stubEnv('HOME', sb.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb.archives);
    const ssh = connectLocal();
    try {
      await expect(deployAccountGate(ssh, { cacheDir: sb.cache, known: { token: 'test-token' }, startupTimeoutMs: 1_500 }))
        .rejects.toThrow(/Multiple account Gate processes/);
      // Neither process was stopped, and official release / gate.pid were NOT overwritten to targetA.
      expect(isAlive(pidA)).toBe(true);
      expect(isAlive(procB.pid!)).toBe(true);
      expect(readFileSync(join(sb.root, 'release'), 'utf8').trim()).toBe(otherB);
      expect(readFileSync(join(sb.root, 'gate.pid'), 'utf8').trim()).toBe(String(pidA));

      // Also verify an unrelated process on live gate.sock is not hidden by stale gate.pid pointing to A.
      try { process.kill(procB.pid!, 'SIGTERM'); } catch { /* ignore */ }
      await waitUntil(() => !isAlive(procB.pid!));
      rmSync(join(sb.root, 'gate.sock'), { force: true });
      const unrelatedScript = join(sb.base, 'unrelated-server.mjs');
      writeFileSync(unrelatedScript, buildTestServerSource({ mode: 'legacy', instanceId: 'inst-unrelated' }));
      const unrelated = spawn(process.execPath, [unrelatedScript], {
        env: { ...process.env, GATE_SOCKET: join(sb.root, 'gate.sock'), GATE_DATA_DIR: join(sb.root, 'data') },
        stdio: 'ignore',
      });
      pidsToKill.add(unrelated.pid!);
      await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));

      await expect(deployAccountGate(ssh, { cacheDir: sb.cache, known: { token: 'test-token' }, startupTimeoutMs: 1_500 }))
        .rejects.toThrow(/Refusing to stop unrelated process/);
      expect(isAlive(pidA)).toBe(true);
      expect(isAlive(unrelated.pid!)).toBe(true);
      expect(readFileSync(join(sb.root, 'release'), 'utf8').trim()).toBe(otherB);
    } finally {
      ssh.end();
    }
  }, 25_000);

  it('refuses to stop same-release dual Linux processes when one holds a renamed busy socket and the other is idle on gate.sock', async () => {
    const queryMonitor = (socketPath: string) => new Promise<{ servers: { sessions: { state: string }[] }[] }>((resolve, reject) => {
      const req = execFileSync(process.execPath, ['-e', `
        import('node:http').then(({ request }) => {
          const r = request({ socketPath: process.argv[1], path: '/api/monitor', headers: { Authorization: 'Bearer test-token' } }, (res) => {
            let body = '';
            res.on('data', (c) => body += c);
            res.on('end', () => process.stdout.write(body));
          });
          r.on('error', (e) => { console.error(e); process.exit(1); });
          r.end();
        });
      `, socketPath], { encoding: 'utf8' });
      try { resolve(JSON.parse(req)); } catch (err) { reject(err); }
    });

    for (const mode of ['legacy', 'normal'] as const) {
      const sb = makeSandbox();
      packTestArchive(sb.base, sb.archives, linuxTarget, { mode: 'normal', instanceId: `inst-new-${mode}` }, `dual-same-new-${mode}`);
      const oldRelease = '1234567890abcdef';

      // Process A (same old release, busy on renamed gate.sock.old) and Process B (same old release, idle on gate.sock).
      const { child: procA, dataDir } = spawnReleaseProcess(
        sb.root,
        oldRelease,
        { mode, instanceId: `inst-A-${mode}` },
        { GATE_TEST_BUSY_FILE: 'busy-a' },
      );
      pidsToKill.add(procA.pid!);
      writeFileSync(join(dataDir, 'busy-a'), '1');
      await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
      renameSync(join(sb.root, 'gate.sock'), join(sb.root, 'gate.sock.old'));

      const { child: procB } = spawnReleaseProcess(
        sb.root,
        oldRelease,
        { mode, instanceId: `inst-B-${mode}` },
        { GATE_TEST_BUSY_FILE: 'busy-b' },
      );
      pidsToKill.add(procB.pid!);
      await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
      writeFileSync(join(sb.root, 'release'), oldRelease);
      writeFileSync(join(sb.root, 'gate.pid'), `${procB.pid!}\n`);

      // Verify A is running and B is idle directly over their respective sockets before deploy.
      const monA = await queryMonitor(join(sb.root, 'gate.sock.old'));
      const monB = await queryMonitor(join(sb.root, 'gate.sock'));
      expect(monA.servers[0]?.sessions[0]?.state).toBe('running');
      expect(monB.servers[0]?.sessions).toEqual([]);

      vi.stubEnv('HOME', sb.home);
      vi.stubEnv('GATE_STANDALONE_DIR', sb.archives);
      const ssh = connectLocal();
      try {
        await expect(deployAccountGate(ssh, { cacheDir: sb.cache, known: { token: 'test-token' }, startupTimeoutMs: 1_500 }))
          .rejects.toThrow(/Multiple account Gate processes/);
        // Neither the busy process A nor the idle process B may be stopped.
        expect(isAlive(procA.pid!)).toBe(true);
        expect(isAlive(procB.pid!)).toBe(true);
        expect(readFileSync(join(sb.root, 'release'), 'utf8').trim()).toBe(oldRelease);
        expect(readFileSync(join(sb.root, 'gate.pid'), 'utf8').trim()).toBe(String(procB.pid));
      } finally {
        ssh.end();
      }
    }
  }, 25_000);

  it('refuses to stop a Linux account Gate if the listening PID changed after the idle check', async () => {
    const sb = makeSandbox();
    packTestArchive(sb.base, sb.archives, linuxTarget, { mode: 'normal', instanceId: 'inst-new' }, 'pid-swap-new');
    const oldRelease = 'oldswap111111111';

    const { child: procA } = spawnReleaseProcess(sb.root, oldRelease, { mode: 'normal', instanceId: 'inst-A' });
    pidsToKill.add(procA.pid!);
    await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
    const pidA = procA.pid!;
    writeFileSync(join(sb.root, 'release'), oldRelease);
    writeFileSync(join(sb.root, 'gate.pid'), `${pidA}\n`);

    vi.stubEnv('HOME', sb.home);
    vi.stubEnv('GATE_STANDALONE_DIR', sb.archives);
    const baseSsh = connectLocal();
    let pidB: number | undefined;
    let swapped = false;
    const wrappedSsh = Object.create(baseSsh, {
      exec: {
        value(command: string, callback: Parameters<Client['exec']>[1]) {
          if (!swapped && command.includes('test -x') && command.includes('/runtime')) {
            swapped = true;
            // Simulate process A exiting and a new process B taking over gate.sock during preparation.
            try { process.kill(pidA, 'SIGTERM'); } catch { /* ignore */ }
            void waitUntil(() => !isAlive(pidA)).then(async () => {
              rmSync(join(sb.root, 'gate.sock'), { force: true });
              const { child: procB } = spawnReleaseProcess(sb.root, oldRelease, { mode: 'normal', instanceId: 'inst-B' });
              pidB = procB.pid!;
              pidsToKill.add(pidB);
              await waitUntil(() => existsSync(join(sb.root, 'gate.sock')));
              baseSsh.exec(command, callback);
            });
            return true;
          }
          return baseSsh.exec(command, callback);
        },
      },
    }) as Client;
    try {
      await expect(deployAccountGate(wrappedSsh, { cacheDir: sb.cache, known: { token: 'test-token' }, startupTimeoutMs: 1_500 }))
        .rejects.toThrow(/changed from pid .* to pid .* refusing to stop/);
      expect(pidB).toBeDefined();
      expect(isAlive(pidB!)).toBe(true);
      expect(readFileSync(join(sb.root, 'release'), 'utf8').trim()).toBe(oldRelease);
      expect(readFileSync(join(sb.root, 'gate.pid'), 'utf8').trim()).toBe(String(pidA));
    } finally {
      baseSsh.end();
    }
  }, 25_000);
});

describe('deployAccountGate on macOS (mocked SSH)', () => {
  interface MacMockState {
    releaseFile?: string;
    releaseNextFile?: string;
    pidFile?: string;
    pidNextFile?: string;
    token: string;
    liveGate?: { instanceId: string; release?: string; pid?: number };
    gateError?: boolean;
    busy: boolean;
    compacting?: boolean;
    monitorError?: boolean;
    monitorPayload?: unknown;
    inspectOutput: string;
    inspectCalls?: number;
    onRuntimeCheck?: () => void;
    kickstartCalls: number;
    bootstrapCalls: number;
    orphanStopCalls: number;
    onKickstart?: () => void;
    onOrphanStop?: () => void;
    pruned: string[];
    releases: Set<string>;
  }

  function createMacSshMock(state: MacMockState) {
    const root = '/Users/me/.gate/account-v1';
    const ssh = Object.assign(new EventEmitter(), {
      exec(command: string, callback: (error: Error | undefined, channel: Duplex & { stderr: PassThrough; close(): void }) => void) {
        const ch = Object.assign(new Duplex({
          emitClose: false,
          read() {},
          write(_chunk, _enc, done) { done(); },
        }), { stderr: new PassThrough(), close() { ch.destroy(); } });
        setImmediate(() => {
          callback(undefined, ch);
          let stdout = '';
          let stderr = '';
          let code = 0;

          if (command === 'uname -s; uname -m') {
            stdout = 'Darwin\narm64\n';
          } else if (command === 'printf %s "$HOME"') {
            stdout = '/Users/me';
          } else if (command.includes('launchctl print "gui/$(id -u)"')) {
            stdout = '';
          } else if (command.startsWith(`cat '${root}/release'`)) {
            stdout = state.releaseFile ?? '';
          } else if (command.startsWith(`cat '${root}/gate.pid'`)) {
            stdout = state.pidFile ?? '';
          } else if (command.startsWith(`cat '${root}/data/token'`)) {
            stdout = state.token;
          } else if (command.includes('inspect_mac_socket') && !command.includes('orphan_pids') && !command.includes('launchctl kickstart -k')) {
            state.inspectCalls = (state.inspectCalls ?? 0) + 1;
            stdout = state.inspectOutput;
          } else if (command.includes('orphan_pids')) {
            const match = / _ '[^']*' '[^']*' '[^']*' '([^']*)' '[^']*'$/.exec(command);
            const expectedPid = match ? Number(match[1]) : 0;
            const owner = parseSocketOwner(state.inspectOutput, true);
            const verified = verifiedListener(owner);
            if (!verified || verified.pid !== expectedPid || verified.launchdManaged || verified.otherLaunchdPid) {
              stderr = `Account Gate listener on ${root}/gate.sock changed from orphan pid ${expectedPid}; refusing to stop.`;
              code = 1;
            } else {
              state.orphanStopCalls++;
              const before = state.inspectOutput;
              state.onOrphanStop?.();
              if (state.inspectOutput === before) state.inspectOutput = 'none\n';
            }
          } else if (command.includes('launchctl kickstart -k')) {
            const match = / _ '[^']*' '[^']*' '[^']*' '([^']*)' '[^']*' '[^']*'$/.exec(command);
            const expectedPid = match?.[1] ?? '';
            const owner = parseSocketOwner(state.inspectOutput, true);
            const verified = verifiedListener(owner);
            if (expectedPid) {
              if (!verified || String(verified.pid) !== expectedPid || !verified.launchdManaged || verified.otherLaunchdPid) {
                stderr = `Account Gate listener on ${root}/gate.sock changed from launchd pid ${expectedPid}; refusing to restart via launchctl.`;
                code = 1;
              } else {
                state.kickstartCalls++;
                state.onKickstart?.();
              }
            } else if (owner.state !== 'none') {
              stderr = `Account Gate state on ${root}/gate.sock changed before start; refusing to launch via launchctl.`;
              code = 1;
            } else {
              state.kickstartCalls++;
              state.onKickstart?.();
            }
          } else if (command.includes('mv -f "$2" "$3"')) {
            const match = / _ '([^']*)' '[^']*' '([^']*)'$/.exec(command);
            if (match) {
              const [, content, dest] = match;
              if (dest === `${root}/release`) state.releaseFile = content.trim();
              else if (dest === `${root}/release.next`) state.releaseNextFile = content.trim();
              else if (dest === `${root}/gate.pid`) state.pidFile = content.trim();
              else if (dest === `${root}/gate.pid.next`) state.pidNextFile = content.trim();
            }
          } else if (command.startsWith('rm -f ')) {
            if (command.includes(`${root}/release.next`)) state.releaseNextFile = undefined;
            if (command.includes(`${root}/gate.pid.next`)) state.pidNextFile = undefined;
          } else if (command.startsWith(`mv -f '${root}/release.next' '${root}/release'`)) {
            state.releaseFile = state.releaseNextFile;
            state.releaseNextFile = undefined;
          } else if (command.includes(`mv -f '${root}/gate.pid.next' '${root}/gate.pid'`)) {
            if (state.pidNextFile) { state.pidFile = state.pidNextFile; state.pidNextFile = undefined; }
          } else if (command.includes('test -x') && command.includes('/runtime')) {
            state.onRuntimeCheck?.();
            stdout = 'ok\n';
          } else if (command.includes('chmod 700 "$2"') || command.includes('gate-runtime') || command.includes('mkdir -p')) {
            stdout = '';
          } else if (command.includes('for entry in *')) {
            const match = / _ '([^']*)' '([^']*)' '([^']*)'$/.exec(command);
            if (match) {
              const [, , keepNew, keepPrev] = match;
              for (const rel of [...state.releases]) {
                if (rel !== keepNew && rel !== keepPrev) { state.releases.delete(rel); state.pruned.push(rel); }
              }
            }
          } else if (command.includes('tail -n 5')) {
            stdout = '';
          } else {
            stderr = `Unhandled mock command: ${command.slice(0, 80)}`;
            code = 1;
          }

          if (stdout) ch.push(stdout);
          ch.push(null);
          if (stderr) ch.stderr.write(stderr);
          ch.stderr.end();
          setImmediate(() => ch.emit('close', code));
        });
        return true;
      },
      openssh_forwardOutStreamLocal(_path: string, done: (error: Error | undefined, stream: Duplex & { close(): void }) => void) {
        if (!state.liveGate || state.gateError) { done(new Error(state.gateError ? 'ETIMEDOUT' : 'ENOENT'), undefined!); return; }
        const stream = Object.assign(new Duplex({
          emitClose: false,
          read() {},
          write(chunk: Buffer | string, _enc, cb) {
            cb();
            const text = chunk.toString();
            const route = /^GET (\S+) HTTP/.exec(text)?.[1];
            let statusLine = 'HTTP/1.0 200 OK';
            let payload: unknown = {};
            if (route === '/api/gate') {
              payload = {
                protocol: 1,
                instanceId: state.liveGate!.instanceId,
                ...(state.liveGate!.release ? { release: state.liveGate!.release } : {}),
                ...(state.liveGate!.pid ? { pid: state.liveGate!.pid } : {}),
              };
            } else if (route === '/api/monitor') {
              if (state.monitorError) {
                statusLine = 'HTTP/1.0 500 Internal Server Error';
                payload = { error: 'monitor failed' };
              } else if (state.monitorPayload !== undefined) {
                payload = state.monitorPayload;
              } else {
                payload = {
                  servers: [{
                    ...(state.compacting ? { compacting: true } : {}),
                    sessions: state.busy ? [{ state: 'running' }] : [],
                  }],
                };
              }
            }
            const body = JSON.stringify(payload);
            const response = `${statusLine}\r\nContent-Type: application/json\r\n\r\n${body}`;
            setImmediate(() => {
              stream.push(response);
              stream.push(null);
              setImmediate(() => stream.emit('close'));
            });
          },
        }), { close() { stream.destroy(); } });
        done(undefined, stream);
      },
      end() {},
    });
    return ssh as unknown as Client;
  }

  function makeFakeDarwinArchive() {
    const dir = mkdtempSync(join(tmpdir(), 'gate-mac-'));
    const file = join(dir, 'gate-bun-darwin-arm64.tar.gz');
    writeFileSync(file, 'fake-darwin-archive');
    const sha256 = createHash('sha256').update('fake-darwin-archive').digest('hex');
    writeFileSync(join(dir, 'gate-bun-darwin-arm64.json'), JSON.stringify({ version, sha256 }));
    return { dir, release: sha256.slice(0, 16) };
  }

  it('updates a managed macOS account Gate via release.next, promotes release only after verifying, and preserves rollback', async () => {
    const { dir, release: newRelease } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    const state: MacMockState = {
      releaseFile: newRelease, // Lying disk record from earlier failure
      pidFile: '9999', // Stale PID
      token: 'mac-tok',
      liveGate: { instanceId: 'mac-1' }, // Legacy: no release field
      busy: false,
      inspectOutput: 'unrelated 55\ngate 4200 oldmac1111111111 launchd\n',
      kickstartCalls: 0,
      bootstrapCalls: 0,
      orphanStopCalls: 0,
      pruned: [],
      releases: new Set(['ancient000000000', 'oldmac1111111111', newRelease]),
      onKickstart() {
        // Before kickstart completes, root/release must still hold the verified old release, not newRelease!
        expect(state.releaseFile).toBe('oldmac1111111111');
        expect(state.releaseNextFile).toBe(newRelease);
        state.liveGate = { instanceId: 'mac-1', release: newRelease, pid: 4300 };
        state.pidFile = '4300';
      },
    };
    try {
      const result = await deployAccountGate(createMacSshMock(state), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(result).toEqual({ socket: '/Users/me/.gate/account-v1/gate.sock', token: 'mac-tok', instanceId: 'mac-1', release: newRelease, restarted: true });
      expect(state.kickstartCalls).toBe(1);
      expect(state.orphanStopCalls).toBe(0);
      expect(state.releaseFile).toBe(newRelease);
      expect(state.releaseNextFile).toBeUndefined();
      expect(state.pidFile).toBe('4300');
      expect(state.releases.has('oldmac1111111111')).toBe(true);
      expect(state.pruned).toEqual(['ancient000000000']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('self-corrects macOS metadata when busy without running launchctl kickstart', async () => {
    const { dir, release: newRelease } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    const state: MacMockState = {
      releaseFile: newRelease,
      pidFile: '9999',
      token: 'mac-tok',
      liveGate: { instanceId: 'mac-1' },
      busy: true,
      inspectOutput: 'gate 4200 oldmac2222222222 launchd\n',
      kickstartCalls: 0,
      bootstrapCalls: 0,
      orphanStopCalls: 0,
      pruned: [],
      releases: new Set(['oldmac2222222222']),
    };
    try {
      const result = await deployAccountGate(createMacSshMock(state), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(result.outdated).toBe(true);
      expect(result.release).toBe('oldmac2222222222');
      expect(state.kickstartCalls).toBe(0);
      expect(state.releaseFile).toBe('oldmac2222222222');
      expect(state.pidFile).toBe('4200');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('stops a verified macOS orphan account Gate before kickstart, and refuses unknown or failed updates honestly', async () => {
    const { dir, release: newRelease } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    try {
      // 1. Verified orphan outside launchd -> stopped before kickstart.
      const orphanState: MacMockState = {
        releaseFile: 'oldmac3333333333',
        pidFile: '',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'gate 4400 oldmac3333333333\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac3333333333', newRelease]),
        onKickstart() {
          stateCheck();
          orphanState.liveGate = { instanceId: 'mac-1', release: newRelease, pid: 4500 };
          orphanState.pidFile = '4500';
        },
      };
      const stateCheck = () => expect(orphanState.orphanStopCalls).toBe(1);
      const updated = await deployAccountGate(createMacSshMock(orphanState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(updated.release).toBe(newRelease);
      expect(orphanState.orphanStopCalls).toBe(1);
      expect(orphanState.kickstartCalls).toBe(1);

      // 2. Unknown socket owner while current is alive -> refuse without kickstart.
      const unknownState: MacMockState = {
        releaseFile: 'oldmac4444444444',
        pidFile: '4400',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'unknown\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac4444444444']),
      };
      await expect(deployAccountGate(createMacSshMock(unknownState), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/Could not identify the account Gate process/);
      expect(unknownState.kickstartCalls).toBe(0);
      expect(unknownState.releaseFile).toBe('oldmac4444444444');

      // 3. Unrelated process only -> refuse without kickstart.
      const unrelatedState: MacMockState = {
        releaseFile: 'oldmac4444444444',
        pidFile: '4400',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'unrelated 5555\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac4444444444']),
      };
      await expect(deployAccountGate(createMacSshMock(unrelatedState), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/Refusing to stop unrelated process/);
      expect(unrelatedState.kickstartCalls).toBe(0);

      // 4. Old process keeps responding after kickstart -> fail, clean release.next, preserve old release & pid.
      const stuckState: MacMockState = {
        releaseFile: 'oldmac5555555555',
        pidFile: '4600',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'gate 4600 oldmac5555555555 launchd\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac5555555555', newRelease]),
      };
      await expect(deployAccountGate(createMacSshMock(stuckState), { cacheDir: dir, known: { token: 'mac-tok' }, startupTimeoutMs: 600 }))
        .rejects.toThrow(new RegExp(`instead of ${newRelease}`));
      expect(stuckState.releaseNextFile).toBeUndefined();
      expect(stuckState.releaseFile).toBe('oldmac5555555555');
      expect(stuckState.pidFile).toBe('4600');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('executes the real inspect_mac_socket script with ps -ww so long commands are not truncated at 79 columns', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-mac-sh-'));
    const binDir = join(base, 'bin');
    const root = join(base, '.gate', 'account-v1');
    const socket = join(root, 'gate.sock');
    const release = '0c5a61a9dcf49ea6';
    const uid = process.getuid!();
    const launchdState = join(base, 'launchd-pid');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });

    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));

    const longCmd = `${root}/bin/gate-runtime --smol ${root}/releases/${release}/server/dist/index.js`;
    expect(longCmd.length).toBeGreaterThan(79);

    writeFileSync(join(binDir, 'lsof'), `#!/bin/sh
printf 'p55\\np4242\\n'
`, { mode: 0o755 });
    writeFileSync(join(binDir, 'launchctl'), `#!/bin/sh
pid=$(cat ${JSON.stringify(launchdState)} 2>/dev/null || true)
[ -n "$pid" ] || exit 1
printf '\\tpid = %s\\n' "$pid"
`, { mode: 0o755 });
    // Reproduce macOS BSD ps over non-tty SSH: truncate to 79 columns unless -ww is passed.
    writeFileSync(join(binDir, 'ps'), `#!/bin/sh
wide=0
pid=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -ww) wide=1 ;;
    -p) shift; pid="$1" ;;
  esac
  shift
done
if [ "$pid" = "55" ]; then
  line="  ${uid} /usr/sbin/sshd -D"
elif [ "$pid" = "4242" ]; then
  line="  ${uid} ${longCmd}"
else
  exit 1
fi
if [ "$wide" = "1" ]; then
  printf '%s\\n' "$line"
else
  printf '%s\\n' "$line" | cut -c1-79
fi
`, { mode: 0o755 });

    const origPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${binDir}:${origPath}`);
    const ssh = connectLocal();
    try {
      // 1. launchd-managed account Gate (alongside a connected sshd client pid 55):
      writeFileSync(launchdState, '4242\n');
      const managed = await inspectSocketOwner(ssh, root, socket, true);
      expect(managed).toEqual({ state: 'gate', pids: [4242], release, launchdManaged: true });

      // 2. Orphan account Gate (launchctl reports no running pid):
      rmSync(launchdState);
      const orphan = await inspectSocketOwner(ssh, root, socket, true);
      expect(orphan).toEqual({ state: 'gate', pids: [4242], release, launchdManaged: false });

      // 3. lsof finds nothing while launchctl still reports a live account Gate PID ->
      // NOT a verified listener (must be 'unverified' so it can block start/restart without being mistaken for socket owner).
      const livePid = process.pid;
      writeFileSync(join(binDir, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      writeFileSync(join(binDir, 'ps'), `#!/bin/sh
wide=0
while [ "$#" -gt 0 ]; do [ "$1" = "-ww" ] && wide=1; shift; done
line="  ${uid} ${longCmd}"
if [ "$wide" = "1" ]; then printf '%s\\n' "$line"; else printf '%s\\n' "$line" | cut -c1-79; fi
`, { mode: 0o755 });
      writeFileSync(launchdState, `${livePid}\n`);
      const launchdOnly = await inspectSocketOwner(ssh, root, socket, true);
      expect(launchdOnly).toEqual({ state: 'unverified', pids: [livePid] });
      expect(verifiedListener(launchdOnly)).toBeUndefined();

      // 4. lsof finds orphan Gate 4242 while launchctl reports a DIFFERENT live PID -> records otherLaunchdPid.
      writeFileSync(join(binDir, 'lsof'), '#!/bin/sh\nprintf "p4242\\n"\n', { mode: 0o755 });
      const orphanWithOtherLaunchd = await inspectSocketOwner(ssh, root, socket, true);
      expect(orphanWithOtherLaunchd).toEqual({
        state: 'gate',
        pids: [4242],
        release,
        launchdManaged: false,
        otherLaunchdPid: livePid,
      });
    } finally {
      ssh.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('covers macOS unreachable, compacting/monitor-error busy, stopped auto-start, and write-pid-then-exit recovery', async () => {
    const { dir, release: newRelease } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    try {
      // 1. Temporarily unreachable live Mac Gate -> MUST NOT run launchctl kickstart -k!
      for (const [inspectOutput, pattern] of [
        ['gate 4200 oldmac6666666666 launchd\n', /is running on .* did not respond/],
        ['unknown\n', /Could not verify whether an account Gate is running/],
        ['unrelated 5555\n', /Refusing to start account Gate while unrelated process/],
      ] as const) {
        const unreachState: MacMockState = {
          releaseFile: 'oldmac6666666666',
          pidFile: '4200',
          token: 'mac-tok',
          liveGate: { instanceId: 'mac-1' },
          gateError: true,
          busy: false,
          inspectOutput,
          kickstartCalls: 0,
          bootstrapCalls: 0,
          orphanStopCalls: 0,
          pruned: [],
          releases: new Set(['oldmac6666666666']),
        };
        await expect(deployAccountGate(createMacSshMock(unreachState), { cacheDir: dir, known: { token: 'mac-tok' } }))
          .rejects.toThrow(pattern);
        expect(unreachState.kickstartCalls).toBe(0);
        expect(unreachState.orphanStopCalls).toBe(0);
        expect(unreachState.releaseFile).toBe('oldmac6666666666');
        expect(unreachState.pidFile).toBe('4200');
      }

      // 2. Compacting, unreadable /api/monitor, missing sessions, or session missing state -> treated as busy, no kickstart.
      for (const extra of [
        { compacting: true },
        { monitorError: true },
        { monitorPayload: { servers: [{ state: 'connected' }] } },
        { monitorPayload: { servers: [{ sessions: [{}] }] } },
      ] as const) {
        const busyState: MacMockState = {
          releaseFile: 'oldmac7777777777',
          pidFile: '4700',
          token: 'mac-tok',
          liveGate: { instanceId: 'mac-1' },
          busy: false,
          ...extra,
          inspectOutput: 'gate 4700 oldmac7777777777 launchd\n',
          kickstartCalls: 0,
          bootstrapCalls: 0,
          orphanStopCalls: 0,
          pruned: [],
          releases: new Set(['oldmac7777777777']),
        };
        const res = await deployAccountGate(createMacSshMock(busyState), { cacheDir: dir, known: { token: 'mac-tok' } });
        expect(res.outdated).toBe(true);
        expect(busyState.kickstartCalls).toBe(0);
      }

      // 2b. Initially stopped (none), then launchd recovers old Gate with a running session during preparation ->
      // re-check before launch detects the recovered Gate and does NOT run launchctl kickstart -k!
      const recoveredMidPrep: MacMockState = {
        releaseFile: 'oldmac7777777778',
        pidFile: '4701',
        token: 'mac-tok',
        liveGate: undefined,
        busy: true,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac7777777778', newRelease]),
        onRuntimeCheck() {
          // Simulate launchd bringing the old Gate back up while the new release is being prepared.
          recoveredMidPrep.liveGate = { instanceId: 'mac-1' };
          recoveredMidPrep.inspectOutput = 'gate 4702 oldmac7777777778 launchd\n';
        },
      };
      const midPrepRes = await deployAccountGate(createMacSshMock(recoveredMidPrep), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(midPrepRes.outdated).toBe(true);
      expect(midPrepRes.restarted).toBeUndefined();
      expect(midPrepRes.release).toBe('oldmac7777777778');
      expect(recoveredMidPrep.inspectCalls).toBe(2);
      expect(recoveredMidPrep.kickstartCalls).toBe(0);
      expect(recoveredMidPrep.pidFile).toBe('4702');

      // 3. Confirmed stopped (inspectOutput = none) -> auto-starts cleanly.
      const stoppedState: MacMockState = {
        releaseFile: 'oldmac8888888888',
        pidFile: '4800',
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac8888888888', newRelease]),
        onKickstart() {
          stoppedState.pidNextFile = '4900';
          stoppedState.liveGate = { instanceId: 'mac-1', release: newRelease, pid: 4900 };
        },
      };
      const started = await deployAccountGate(createMacSshMock(stoppedState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(started.release).toBe(newRelease);
      expect(started.restarted).toBe(true);
      expect(stoppedState.releaseFile).toBe(newRelease);
      expect(stoppedState.pidFile).toBe('4900');
      expect(stoppedState.releaseNextFile).toBeUndefined();
      expect(stoppedState.pidNextFile).toBeUndefined();

      // 4. Exits immediately after writing gate.pid.next -> official gate.pid & release untouched, retry recovers!
      const exitAfterPidState: MacMockState = {
        releaseFile: 'oldmac9999999999',
        pidFile: '5000',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'gate 5000 oldmac9999999999 launchd\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac9999999999', newRelease]),
        onKickstart() {
          // New process writes staged gate.pid.next then exits before serving /api/gate.
          exitAfterPidState.pidNextFile = '5001';
          exitAfterPidState.liveGate = undefined;
          exitAfterPidState.inspectOutput = 'none\n';
        },
      };
      await expect(deployAccountGate(createMacSshMock(exitAfterPidState), { cacheDir: dir, known: { token: 'mac-tok' }, startupTimeoutMs: 600 }))
        .rejects.toThrow(/did not start/);
      expect(exitAfterPidState.releaseFile).toBe('oldmac9999999999');
      expect(exitAfterPidState.pidFile).toBe('5000');
      expect(exitAfterPidState.releaseNextFile).toBeUndefined();
      expect(exitAfterPidState.pidNextFile).toBeUndefined();

      // Next retry sees stopped (none), starts cleanly, and updates official release & gate.pid.
      exitAfterPidState.onKickstart = () => {
        exitAfterPidState.pidNextFile = '5002';
        exitAfterPidState.liveGate = { instanceId: 'mac-1', release: newRelease, pid: 5002 };
      };
      const recovered = await deployAccountGate(createMacSshMock(exitAfterPidState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(recovered.release).toBe(newRelease);
      expect(exitAfterPidState.releaseFile).toBe(newRelease);
      expect(exitAfterPidState.pidFile).toBe('5002');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reuses and starts legacy macOS builds that omit release in /api/gate, and refuses unverified process ownership', async () => {
    const { dir, release: legacyTarget } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    try {
      // 1. Target legacy build already running -> two consecutive deploys reuse PID 6100 without kickstart.
      const reuseState: MacMockState = {
        releaseFile: 'stale00000000000',
        pidFile: '9999',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' }, // No release in /api/gate
        busy: false,
        inspectOutput: `gate 6100 ${legacyTarget} launchd\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([legacyTarget]),
      };
      const first = await deployAccountGate(createMacSshMock(reuseState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(first.release).toBe(legacyTarget);
      expect(first.restarted).toBeUndefined();
      expect(reuseState.kickstartCalls).toBe(0);
      expect(reuseState.releaseFile).toBe(legacyTarget);
      expect(reuseState.pidFile).toBe('6100');

      const second = await deployAccountGate(createMacSshMock(reuseState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(second.release).toBe(legacyTarget);
      expect(second.restarted).toBeUndefined();
      expect(reuseState.kickstartCalls).toBe(0);
      expect(reuseState.pidFile).toBe('6100');

      // 2. First start from stopped state with a legacy build omitting release, then reuse on second deploy.
      const startState: MacMockState = {
        releaseFile: '',
        pidFile: '',
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([legacyTarget]),
        onKickstart() {
          startState.liveGate = { instanceId: 'mac-1' }; // Omits release & pid
          startState.inspectOutput = `gate 6200 ${legacyTarget} launchd\n`;
        },
      };
      const started = await deployAccountGate(createMacSshMock(startState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(started.release).toBe(legacyTarget);
      expect(started.restarted).toBe(true);
      expect(startState.releaseFile).toBe(legacyTarget);
      expect(startState.pidFile).toBe('6200');
      expect(startState.releaseNextFile).toBeUndefined();

      const reused = await deployAccountGate(createMacSshMock(startState), { cacheDir: dir, known: { token: 'mac-tok' } });
      expect(reused.release).toBe(legacyTarget);
      expect(reused.restarted).toBeUndefined();
      expect(startState.kickstartCalls).toBe(1);

      // 3. Unverifiable process ownership after start (unknown) -> fails without writing official release/gate.pid.
      const unverifiedState: MacMockState = {
        releaseFile: 'oldmac0000000001',
        pidFile: '6300',
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac0000000001', legacyTarget]),
        onKickstart() {
          unverifiedState.liveGate = { instanceId: 'mac-1' };
          unverifiedState.inspectOutput = 'unknown\n';
        },
      };
      await expect(deployAccountGate(createMacSshMock(unverifiedState), { cacheDir: dir, known: { token: 'mac-tok' }, startupTimeoutMs: 600 }))
        .rejects.toThrow(/Could not identify the account Gate process/);
      expect(unverifiedState.releaseFile).toBe('oldmac0000000001');
      expect(unverifiedState.pidFile).toBe('6300');
      expect(unverifiedState.releaseNextFile).toBeUndefined();

      // 4. Interface explicitly reports a mismatched release even if process path matches -> still fails.
      const mismatchState: MacMockState = {
        releaseFile: 'oldmac0000000002',
        pidFile: '6400',
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac0000000002', legacyTarget]),
        onKickstart() {
          mismatchState.liveGate = { instanceId: 'mac-1', release: 'oldmac0000000002', pid: 6401 };
          mismatchState.inspectOutput = `gate 6401 ${legacyTarget} launchd\n`;
        },
      };
      await expect(deployAccountGate(createMacSshMock(mismatchState), { cacheDir: dir, known: { token: 'mac-tok' }, startupTimeoutMs: 600 }))
        .rejects.toThrow(new RegExp(`responded with release oldmac0000000002 instead of ${legacyTarget}`));
      expect(mismatchState.releaseFile).toBe('oldmac0000000002');
      expect(mismatchState.pidFile).toBe('6400');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses to stop or kickstart macOS Gate when legacy /api/gate omits release and socket owner release cannot be verified', async () => {
    const { dir, release: target } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    try {

      // 1. Single Gate process whose command line does not yield a release ('gate 6100 - launchd').
      const unknownRelState: MacMockState = {
        releaseFile: 'oldmac0000000003',
        pidFile: '6100',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: 'gate 6100 - launchd\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac0000000003', target]),
      };
      await expect(deployAccountGate(createMacSshMock(unknownRelState), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/Could not verify the running release/);
      expect(unknownRelState.kickstartCalls).toBe(0);
      expect(unknownRelState.bootstrapCalls).toBe(0);
      expect(unknownRelState.orphanStopCalls).toBe(0);
      expect(unknownRelState.releaseFile).toBe('oldmac0000000003');
      expect(unknownRelState.pidFile).toBe('6100');

      // 2. Two Gate processes with different releases (one launchd-managed and one orphan).
      const mixedRelState: MacMockState = {
        releaseFile: 'oldmac1111111111',
        pidFile: '6100',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1' },
        busy: false,
        inspectOutput: `gate 6100 ${target} launchd\ngate 6101 oldmac2222222222\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac1111111111', 'oldmac2222222222', target]),
      };
      await expect(deployAccountGate(createMacSshMock(mixedRelState), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/Multiple account Gate processes/);
      expect(mixedRelState.kickstartCalls).toBe(0);
      expect(mixedRelState.bootstrapCalls).toBe(0);
      expect(mixedRelState.orphanStopCalls).toBe(0);
      expect(mixedRelState.releaseFile).toBe('oldmac1111111111');
      expect(mixedRelState.pidFile).toBe('6100');

      // 2b. Two Gate processes with the SAME old release (both legacy and modern reporting) -> refuses to stop or kickstart.
      for (const liveGate of [{ instanceId: 'mac-1' }, { instanceId: 'mac-1', release: 'oldmac1111111111', pid: 6100 }]) {
        const sameRelDualState: MacMockState = {
          releaseFile: 'oldmac1111111111',
          pidFile: '6100',
          token: 'mac-tok',
          liveGate,
          busy: false,
          inspectOutput: 'gate 6100 oldmac1111111111 launchd\ngate 6101 oldmac1111111111\n',
          kickstartCalls: 0,
          bootstrapCalls: 0,
          orphanStopCalls: 0,
          pruned: [],
          releases: new Set(['oldmac1111111111', target]),
        };
        await expect(deployAccountGate(createMacSshMock(sameRelDualState), { cacheDir: dir, known: { token: 'mac-tok' } }))
          .rejects.toThrow(/Multiple account Gate processes/);
        expect(sameRelDualState.kickstartCalls).toBe(0);
        expect(sameRelDualState.bootstrapCalls).toBe(0);
        expect(sameRelDualState.orphanStopCalls).toBe(0);
        expect(sameRelDualState.releaseFile).toBe('oldmac1111111111');
        expect(sameRelDualState.pidFile).toBe('6100');
      }

      // 3. Stopped initially, then recovers mid-prep with unverifiable release -> refuses without kickstarting.
      const midPrepUnverified: MacMockState = {
        releaseFile: 'oldmac0000000004',
        pidFile: '6199',
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: 'none\n',
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set(['oldmac0000000004', target]),
        onRuntimeCheck() {
          midPrepUnverified.liveGate = { instanceId: 'mac-1' };
          midPrepUnverified.inspectOutput = 'gate 6200 - launchd\n';
        },
      };
      await expect(deployAccountGate(createMacSshMock(midPrepUnverified), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/Could not verify the running release/);
      expect(midPrepUnverified.kickstartCalls).toBe(0);
      expect(midPrepUnverified.bootstrapCalls).toBe(0);
      expect(midPrepUnverified.orphanStopCalls).toBe(0);
      expect(midPrepUnverified.releaseFile).toBe('oldmac0000000004');
      expect(midPrepUnverified.pidFile).toBe('6199');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects launchd-only macOS ownership when lsof misses the live socket owner, for both A=target/B=old and A=old/B=target', async () => {
    const { dir, release: target } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    const base = mkdtempSync(join(tmpdir(), 'gate-mac-launchd-only-'));
    const binDir = join(base, 'bin');
    const root = join(base, '.gate', 'account-v1');
    const socket = join(root, 'gate.sock');
    const uid = process.getuid!();
    const livePid = process.pid;
    const oldRel = 'oldmacaaaaaaaaaa';
    mkdirSync(binDir, { recursive: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    writeFileSync(join(binDir, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(binDir, 'launchctl'), `#!/bin/sh\nprintf '\\tpid = %s\\n' ${livePid}\n`, { mode: 0o755 });

    const origPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${binDir}:${origPath}`);
    const localSsh = connectLocal();
    try {
      // Test both directions with the real inspect_mac_socket script feeding into deployAccountGate:
      // 1) launchctl points to A = target, lsof finds nothing, B = old legacy (omits release) responds on gate.sock.
      // 2) launchctl points to A = old, lsof finds nothing, B = target legacy (omits release) responds on gate.sock.
      // Plus: launchctl points to A = old, lsof finds nothing, B = old modern (reports release) responds on gate.sock.
      for (const scenario of [
        { launchdRel: target, liveGate: { instanceId: 'mac-B-old' } },
        { launchdRel: oldRel, liveGate: { instanceId: 'mac-B-target' } },
        { launchdRel: oldRel, liveGate: { instanceId: 'mac-B-old-modern', release: oldRel, pid: 7200 } },
      ]) {
        const cmd = `${root}/bin/gate-runtime --smol ${root}/releases/${scenario.launchdRel}/server/dist/index.js`;
        writeFileSync(join(binDir, 'ps'), `#!/bin/sh\nprintf '  %s %s\\n' ${uid} ${JSON.stringify(cmd)}\n`, { mode: 0o755 });
        const inspected = await inspectSocketOwner(localSsh, root, socket, true);
        expect(inspected).toEqual({ state: 'unverified', pids: [livePid] });

        const state: MacMockState = {
          releaseFile: oldRel,
          pidFile: String(livePid),
          token: 'mac-tok',
          liveGate: scenario.liveGate,
          busy: false,
          inspectOutput: `launchd ${livePid}\n`,
          kickstartCalls: 0,
          bootstrapCalls: 0,
          orphanStopCalls: 0,
          pruned: [],
          releases: new Set([oldRel, target]),
        };
        await expect(deployAccountGate(createMacSshMock(state), { cacheDir: dir, known: { token: 'mac-tok' } }))
          .rejects.toThrow(/could not be verified/);
        expect(state.kickstartCalls).toBe(0);
        expect(state.bootstrapCalls).toBe(0);
        expect(state.orphanStopCalls).toBe(0);
        expect(state.releaseFile).toBe(oldRel);
        expect(state.pidFile).toBe(String(livePid));
      }

      // Also verify launchd-only blocks starting when no Gate responds on gate.sock (unreachable).
      const unreachableState: MacMockState = {
        releaseFile: oldRel,
        pidFile: String(livePid),
        token: 'mac-tok',
        liveGate: undefined,
        busy: false,
        inspectOutput: `launchd ${livePid}\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([oldRel, target]),
      };
      await expect(deployAccountGate(createMacSshMock(unreachableState), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/could not be verified/);
      expect(unreachableState.kickstartCalls).toBe(0);

      // And verify Rule 4: lsof verifies orphan B (old) while launchd manages a different live process A -> refuses restart.
      const mismatchedLaunchd: MacMockState = {
        releaseFile: oldRel,
        pidFile: '6100',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-B-orphan' },
        busy: false,
        inspectOutput: `gate 6101 ${oldRel}\nlaunchd 6100\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([oldRel, target]),
      };
      await expect(deployAccountGate(createMacSshMock(mismatchedLaunchd), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/launchd manages pid 6100/);
      expect(mismatchedLaunchd.kickstartCalls).toBe(0);
      expect(mismatchedLaunchd.orphanStopCalls).toBe(0);
      expect(mismatchedLaunchd.releaseFile).toBe(oldRel);
      expect(mismatchedLaunchd.pidFile).toBe('6100');
    } finally {
      localSsh.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(base, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to stop or kickstart macOS managed and orphan Gates when the listening PID changes before action (mocked deploy and real shell scripts)', async () => {
    const { dir, release: target } = makeFakeDarwinArchive();
    vi.stubEnv('GATE_STANDALONE_DIR', dir);
    const oldRel = 'oldmacswap111111';
    try {
      // 1. macOS launchd-managed deploy: listener changes from 4200 to 4201 during preparation -> no kickstart, records preserved.
      const managedSwap: MacMockState = {
        releaseFile: oldRel,
        pidFile: '4200',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1', release: oldRel, pid: 4200 },
        busy: false,
        inspectOutput: `gate 4200 ${oldRel} launchd\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([oldRel, target]),
        onRuntimeCheck() {
          managedSwap.inspectOutput = `gate 4201 ${oldRel} launchd\n`;
        },
      };
      await expect(deployAccountGate(createMacSshMock(managedSwap), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/changed from launchd pid 4200/);
      expect(managedSwap.kickstartCalls).toBe(0);
      expect(managedSwap.orphanStopCalls).toBe(0);
      expect(managedSwap.releaseFile).toBe(oldRel);
      expect(managedSwap.pidFile).toBe('4200');
      expect(managedSwap.releaseNextFile).toBeUndefined();

      // 2. macOS orphan deploy: listener changes from 4400 to 4401 during preparation -> no orphan stop, no kickstart, records preserved.
      const orphanSwap: MacMockState = {
        releaseFile: oldRel,
        pidFile: '4400',
        token: 'mac-tok',
        liveGate: { instanceId: 'mac-1', release: oldRel, pid: 4400 },
        busy: false,
        inspectOutput: `gate 4400 ${oldRel}\n`,
        kickstartCalls: 0,
        bootstrapCalls: 0,
        orphanStopCalls: 0,
        pruned: [],
        releases: new Set([oldRel, target]),
        onRuntimeCheck() {
          orphanSwap.inspectOutput = `gate 4401 ${oldRel}\n`;
        },
      };
      await expect(deployAccountGate(createMacSshMock(orphanSwap), { cacheDir: dir, known: { token: 'mac-tok' } }))
        .rejects.toThrow(/changed from orphan pid 4400/);
      expect(orphanSwap.orphanStopCalls).toBe(0);
      expect(orphanSwap.kickstartCalls).toBe(0);
      expect(orphanSwap.releaseFile).toBe(oldRel);
      expect(orphanSwap.pidFile).toBe('4400');
      expect(orphanSwap.releaseNextFile).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }

    // 3. Execute the REAL launchMacAccountGate and stopMacOrphanSocketOwner shell scripts against fake lsof/launchctl/ps/plutil.
    const base = mkdtempSync(join(tmpdir(), 'gate-mac-real-guard-'));
    const binDir = join(base, 'bin');
    const root = join(base, '.gate', 'account-v1');
    const socket = join(root, 'gate.sock');
    const start = join(root, 'start.sh');
    const lsofOut = join(base, 'lsof-out');
    const launchdOut = join(base, 'launchd-out');
    const kickstartLog = join(base, 'kickstart.log');
    const uid = process.getuid!();
    mkdirSync(binDir, { recursive: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));

    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const liveChildPid = liveChild.pid!;
    const cmd = `${root}/bin/gate-runtime --smol ${root}/releases/${oldRel}/server/dist/index.js`;
    writeFileSync(join(binDir, 'lsof'), `#!/bin/sh\ncat ${JSON.stringify(lsofOut)} 2>/dev/null || exit 1\n`, { mode: 0o755 });
    writeFileSync(join(binDir, 'launchctl'), `#!/bin/sh
if [ "$1" = "print" ]; then
  pid=$(cat ${JSON.stringify(launchdOut)} 2>/dev/null || true)
  [ -n "$pid" ] || exit 1
  printf '\\tpid = %s\\n' "$pid"
  exit 0
fi
printf '%s\\n' "$*" >> ${JSON.stringify(kickstartLog)}
`, { mode: 0o755 });
    writeFileSync(join(binDir, 'ps'), `#!/bin/sh\nprintf '  %s %s\\n' ${uid} ${JSON.stringify(cmd)}\n`, { mode: 0o755 });
    writeFileSync(join(binDir, 'plutil'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const origPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${binDir}:${origPath}`);
    const localSsh = connectLocal();
    try {
      // 3a. launchMacAccountGate: lsof & launchctl both shifted from 4242 to liveChildPid -> refuses, zero kickstart.
      writeFileSync(lsofOut, `p${liveChildPid}\n`);
      writeFileSync(launchdOut, `${liveChildPid}\n`);
      await expect(launchMacAccountGate(localSsh, root, socket, start, 4242))
        .rejects.toThrow(/changed from launchd pid 4242/);
      expect(existsSync(kickstartLog)).toBe(false);

      // 3b. launchMacAccountGate: lsof still shows 4242, but launchctl shifted to liveChildPid -> refuses, zero kickstart.
      writeFileSync(lsofOut, 'p4242\n');
      writeFileSync(launchdOut, `${liveChildPid}\n`);
      await expect(launchMacAccountGate(localSsh, root, socket, start, 4242))
        .rejects.toThrow(/changed from launchd pid 4242/);
      expect(existsSync(kickstartLog)).toBe(false);

      // 3c. stopMacOrphanSocketOwner: lsof shifted from 4242 to liveChildPid -> refuses and leaves liveChild alive!
      writeFileSync(lsofOut, `p${liveChildPid}\n`);
      rmSync(launchdOut, { force: true });
      await expect(stopMacOrphanSocketOwner(localSsh, root, socket, 4242, 1_000))
        .rejects.toThrow(/changed from orphan pid 4242/);
      expect(isAlive(liveChildPid)).toBe(true);

      // 3d. launchMacAccountGate: both lsof and launchctl match expected PID 4242 -> kickstarts cleanly.
      writeFileSync(lsofOut, 'p4242\n');
      writeFileSync(launchdOut, '4242\n');
      await launchMacAccountGate(localSsh, root, socket, start, 4242);
      expect(readFileSync(kickstartLog, 'utf8')).toContain('kickstart -k');
    } finally {
      try { process.kill(liveChildPid, 'SIGKILL'); } catch { /* ignore */ }
      localSsh.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('AccountGates refresh tunnel preservation', () => {
  it('updates corrected release in DB without resetting healthy tunnels when outdated, and resets only on restart', async () => {
    const db = createDb(':memory:');
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, tmpdir());
    try {
      const account = db.createServer({ name: 'Box', host: 'box', port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
      const initial = { accountId: account.id, instanceId: 'inst-1', token: 'tok', socket: '/tmp/a.sock', release: 'wrongnew', adopted: 1 };
      db.accountGates.save(initial);
      db.accountGates.markAdopted(account.id);

      const reset = vi.fn();
      const open = vi.fn(async () => 'http://127.0.0.1:1');
      const deployMock = vi.fn<() => Promise<AccountGate>>();
      const internal = manager as unknown as {
        entries: Map<string, { tunnel: { reset: typeof reset; close(): void }; record: typeof initial; recovering?: Promise<void>; recoveredAt: number; nextUpdate: number }>;
        deploy: typeof deployMock;
        open: typeof open;
        refresh(accountId: string, entry: unknown, reason: 'restart' | 'update'): void;
      };
      const entry: {
        tunnel: { reset: typeof reset; close(): void };
        record: typeof initial;
        recovering?: Promise<void>;
        recoveredAt: number;
        nextUpdate: number;
      } = { tunnel: { reset, close() {} }, record: initial, recoveredAt: 0, nextUpdate: 0 };
      internal.entries.set(account.id, entry);
      internal.deploy = deployMock;
      internal.open = open;

      // 1. Outdated busy Gate corrects DB release without dropping active tunnel channels, and schedules retry.
      deployMock.mockResolvedValueOnce({ socket: '/tmp/a.sock', token: 'tok', instanceId: 'inst-1', release: 'realold', outdated: true });
      internal.refresh(account.id, entry, 'update');
      await entry.recovering;
      expect(db.accountGates.get(account.id)?.release).toBe('realold');
      expect(reset).not.toHaveBeenCalled();
      expect(entry.nextUpdate).toBeGreaterThan(Date.now() + 9 * 60_000);

      // 2. Failed update schedules retry in 10 minutes.
      entry.nextUpdate = 0;
      deployMock.mockRejectedValueOnce(new Error('Could not identify the account Gate process'));
      internal.refresh(account.id, entry, 'update');
      await entry.recovering;
      expect(reset).not.toHaveBeenCalled();
      expect(entry.nextUpdate).toBeGreaterThan(Date.now() + 9 * 60_000);

      // 3. Actual restart resets the tunnel and re-opens.
      deployMock.mockResolvedValueOnce({ socket: '/tmp/a.sock', token: 'tok', instanceId: 'inst-1', release: 'newrel', restarted: true });
      internal.refresh(account.id, entry, 'update');
      await entry.recovering;
      expect(db.accountGates.get(account.id)?.release).toBe('newrel');
      expect(reset).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      manager.close();
      gateways.close();
      db.close();
    }
  });
});
