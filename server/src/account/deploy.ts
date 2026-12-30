// Deploy and start a Gate for one SSH account. The parent uploads a verified standalone build,
// so the remote host needs neither internet access nor a JavaScript runtime.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { Client } from 'ssh2';
import { hasProxyEnv, interactiveProxyEnv } from '../agents/executable.js';
import { connectLocal, LocalClient } from '../local.js';
import { execRemote, quote } from '../ssh.js';
import { socketJson } from './remote.js';
// Read the version at runtime: Node rejects JSON imports without an import attribute, which Bun accepts.
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

export const accountProtocol = 1;
// Releases before this version cannot run as an account Gate; an old build would ignore GATE_SOCKET and listen on TCP.
export const firstAccountRelease = '1.10.0';
const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((value) => value.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
export class AccountGateUnsupported extends Error {}
export interface AccountGate {
  socket: string; token: string; instanceId: string; release: string;
  // Set when an older build kept running because a conversation on it was busy.
  outdated?: boolean;
  // Set when this call started or restarted the account Gate process.
  restarted?: boolean;
}
type Archive = { file: string; sha256: string };
type GateIdentity = { protocol?: number; instanceId?: string; release?: string; pid?: number };
export type SocketOwner =
  | { state: 'none' }
  | { state: 'unknown' }
  | { state: 'unrelated'; pids: number[] }
  | { state: 'unverified'; pids: number[] }
  | { state: 'gate'; pids: number[]; release?: string; launchdManaged?: boolean; otherLaunchdPid?: number };

export interface VerifiedListener {
  pid: number;
  release: string;
  launchdManaged?: boolean;
  otherLaunchdPid?: number;
}

export function verifiedListener(owner: SocketOwner | undefined): VerifiedListener | undefined {
  if (!owner || owner.state !== 'gate' || owner.pids.length !== 1 || !owner.release) return undefined;
  return {
    pid: owner.pids[0],
    release: owner.release,
    launchdManaged: owner.launchdManaged,
    otherLaunchdPid: owner.otherLaunchdPid,
  };
}

function unverifiedOwnerError(owner: SocketOwner, socket: string, phase: 'update' | 'start', detail = ''): Error {
  if (owner.state === 'unrelated') {
    return new Error(phase === 'start'
      ? `Refusing to start account Gate while unrelated process (${owner.pids.join(', ')}) is listening on ${socket}.`
      : `Refusing to stop unrelated process (${owner.pids.join(', ')}) listening on ${socket}.`);
  }
  if (owner.state === 'unverified') {
    return new Error(`Account Gate (pid ${owner.pids.join(', ')}) was reported outside socket inspection and could not be verified on ${socket}${detail}. Leaving it untouched to retry later.`);
  }
  if (owner.state === 'gate') {
    if (owner.pids.length !== 1) {
      return new Error(`Multiple account Gate processes (${owner.pids.join(', ')}) match ${socket}; refusing to stop them automatically.`);
    }
    if (phase === 'start') {
      return new Error(`Account Gate (pid ${owner.pids.join(', ')}) is running on ${socket} but did not respond${detail}. Leaving it untouched to retry later.`);
    }
    return new Error(`Could not verify the running release of the account Gate on ${socket}. Leaving it untouched to retry later.`);
  }
  if (phase === 'start') {
    return new Error(`Could not verify whether an account Gate is running on ${socket}. Leaving it untouched to retry later.`);
  }
  return new Error(`Could not identify the account Gate process listening on ${socket}.`);
}
const validRelease = (value: string) => /^[A-Za-z0-9._-]+$/.test(value);

const targets: Record<string, Record<string, string>> = {
  Linux: { x86_64: 'linux-x64', amd64: 'linux-x64', aarch64: 'linux-arm64', arm64: 'linux-arm64' },
  Darwin: { x86_64: 'darwin-x64', arm64: 'darwin-arm64' },
};
// On macOS the account Gate runs as a LaunchAgent in the signed-in desktop session, so tools see its keychain.
export const accountLabel = 'com.marukohe.gate.account.v1';
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function sha256(file: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// Prefer a build next to this Gate (source checkouts and offline installs), then the matching release asset.
const run = promisify(execFile);
const defaultInstallDir = fileURLToPath(new URL('../../../', import.meta.url));
const standaloneEntries = ['runtime', 'package.json', 'standalone.json', 'bin', 'server', 'client', 'node_modules'] as const;
const FETCH_STALL_MS = 30_000;
const isLoopbackUrl = (url: string) => /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);

async function resolveLocalProxyEnv(): Promise<Record<string, string>> {
  if (hasProxyEnv(process.env) || process.platform === 'win32') return {};
  const local = connectLocal();
  try { return await interactiveProxyEnv(local); }
  catch { return {}; }
  finally { local.end(); }
}

async function fetchToFile(url: string, destination: string, timeout: number) {
  const controller = new AbortController();
  const overall = setTimeout(() => controller.abort(new Error(`Download timed out after ${Math.ceil(timeout / 1000)}s.`)), timeout);
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(new Error('Download stalled without receiving data.')), Math.min(FETCH_STALL_MS, timeout));
  };
  resetStall();
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    const reader = response.body.getReader();
    const body = Readable.from((async function* () {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStall();
          yield value;
        }
      } finally { reader.releaseLock(); }
    })());
    await pipeline(body, createWriteStream(destination, { mode: 0o600 }), { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(overall);
    clearTimeout(stallTimer);
  }
}

async function curlToFile(url: string, destination: string, timeout: number, env: NodeJS.ProcessEnv) {
  await run('curl', [
    '--fail', '--silent', '--show-error', '--location',
    '--retry', '2', '--retry-delay', '2',
    '--connect-timeout', '20',
    '--speed-time', '30', '--speed-limit', '1024',
    '--max-time', String(Math.ceil(timeout / 1000)),
    '--output', destination, url,
  ], { env }).catch((failure: Error & { stderr?: string; code?: string }) => {
    const detail = (failure.stderr || failure.message).trim().split('\n').at(-1);
    throw Object.assign(new Error(detail || 'curl download failed.'), { code: failure.code });
  });
}

// Node's fetch ignores proxy settings; curl honors HTTPS_PROXY and ALL_PROXY (including exports from ~/.zshrc / ~/.bashrc).
// When a proxy is configured for a non-loopback URL, use curl first; otherwise try fetch with stall detection and fall back to curl.
async function download(url: string, destination: string, timeout: number, proxyEnv?: Record<string, string>) {
  const env = proxyEnv && Object.keys(proxyEnv).length ? { ...process.env, ...proxyEnv } : process.env;
  if (!isLoopbackUrl(url) && hasProxyEnv(env)) {
    try {
      await curlToFile(url, destination, timeout, env);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
  }
  try {
    await fetchToFile(url, destination, timeout);
  } catch (error) {
    if ((error as { status?: number }).status) throw error;
    await curlToFile(url, destination, timeout, env).catch((curlError: Error) => {
      throw new Error(`${(error as Error).message}; curl: ${curlError.message}`);
    });
  }
}

// When this Gate is itself a standalone installation for the same OS/arch, reuse its files directly
// instead of re-downloading the release archive from GitHub.
export async function localStandaloneRoot(target: string, installDir = defaultInstallDir): Promise<string | undefined> {
  const manifestPath = join(installDir, 'standalone.json');
  const runtimePath = join(installDir, 'runtime');
  const serverEntry = join(installDir, 'server', 'dist', 'index.js');
  if (!existsSync(manifestPath) || !existsSync(runtimePath) || !existsSync(serverEntry)) return undefined;
  try {
    const meta = JSON.parse(await readFile(manifestPath, 'utf8')) as { asset?: unknown; version?: unknown };
    if (meta.asset === `gate-bun-${target}` && meta.version === version) return installDir;
  } catch { /* Ignore unreadable standalone manifest. */ }
  return undefined;
}

async function localInstallRelease(installDir: string): Promise<string> {
  const hash = createHash('sha256');
  hash.update(version + '\0');
  for (const rel of ['runtime', 'server/dist/index.js', 'package.json']) {
    hash.update(rel + '\0' + await sha256(join(installDir, rel)) + '\n');
  }
  return hash.digest('hex').slice(0, 16);
}

async function packLocalStandalone(installDir: string, directory: string, name: string, manifest: string): Promise<Archive> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, name);
  if (existsSync(file) && existsSync(manifest)) {
    try {
      const meta = JSON.parse(await readFile(manifest, 'utf8')) as { version?: unknown; sha256?: unknown };
      if (meta.version === version && typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/.test(meta.sha256) && await sha256(file) === meta.sha256) {
        return { file, sha256: meta.sha256 };
      }
    } catch { /* Rebuild local standalone archive below. */ }
  }
  const entries = standaloneEntries.filter((entry) => existsSync(join(installDir, entry)));
  const partial = `${file}.${randomUUID()}`;
  const partialManifest = `${manifest}.${randomUUID()}`;
  try {
    await run('tar', ['-czf', partial, '-C', installDir, ...entries], { timeout: 120_000 });
    const digest = await sha256(partial);
    await writeFile(partialManifest, JSON.stringify({ version, sha256: digest }) + '\n', { mode: 0o600 });
    await rename(partial, file);
    await rename(partialManifest, manifest);
    return { file, sha256: digest };
  } finally {
    await rm(partial, { force: true }).catch(() => {});
    await rm(partialManifest, { force: true }).catch(() => {});
  }
}

// Prefer a build next to this Gate (source checkouts and offline installs), then a matching standalone install,
// then the matching release asset. Without network access, a verified build in the cache directory is reused.
export async function standaloneArchive(target: string, cacheDir: string, options: { installDir?: string } = {}): Promise<Archive> {
  const name = `gate-bun-${target}.tar.gz`;
  const localDirs = [process.env.GATE_STANDALONE_DIR, fileURLToPath(new URL('../../../dist/standalone/', import.meta.url))]
    .filter((dir): dir is string => !!dir);
  for (const dir of localDirs) {
    const candidate = join(dir, name);
    if (!existsSync(candidate)) continue;
    const localManifest = join(dir, `gate-bun-${target}.json`);
    if (existsSync(localManifest)) {
      try {
        const meta = JSON.parse(await readFile(localManifest, 'utf8')) as { version?: unknown };
        if (typeof meta.version === 'string' && meta.version !== version) continue;
      } catch { /* Ignore unreadable local manifest. */ }
    }
    return { file: candidate, sha256: await sha256(candidate) };
  }
  const directory = join(cacheDir, version);
  const file = join(directory, name);
  const manifest = join(directory, `gate-bun-${target}.json`);
  const localInstall = await localStandaloneRoot(target, options.installDir);
  if (localInstall) return packLocalStandalone(localInstall, directory, name, manifest);
  if (newer(firstAccountRelease, version)) {
    throw new Error(`Gate ${version} has no release build that runs as an account Gate. Build one with python3 packaging/build.py dist/standalone --targets ${target}.`);
  }
  const base = (process.env.GATE_RELEASE_BASE || 'https://github.com/Marukohe/Gate/releases/download/v' + version).replace(/\/$/, '');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const offline = (cause: Error) => new Error(`Could not download Gate ${version} for ${target} from ${base} (${cause.message}). ` +
    `Check this machine's network or HTTPS_PROXY, or place ${name} and gate-bun-${target}.json from the release in ${directory}.`);
  const proxyEnv = isLoopbackUrl(base) ? {} : await resolveLocalProxyEnv();
  const partialManifest = `${manifest}.${randomUUID()}`;
  try {
    await download(`${base}/gate-bun-${target}.json`, partialManifest, 15_000, proxyEnv);
    await rename(partialManifest, manifest);
  } catch (error) {
    await rm(partialManifest, { force: true });
    if ((error as { status?: number }).status === 404) throw new Error(`Gate ${version} has no ${target} build to deploy.`);
    if (!existsSync(manifest)) throw offline(error as Error);
  }
  const expected = String((JSON.parse(await readFile(manifest, 'utf8')) as { sha256?: unknown }).sha256);
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid Gate release metadata.');
  if (existsSync(file) && await sha256(file) === expected) return { file, sha256: expected };
  const partial = `${file}.${randomUUID()}`;
  try {
    await download(`${base}/${name}`, partial, 300_000, proxyEnv).catch((error: Error) => { throw offline(error); });
    if (await sha256(partial) !== expected) throw new Error('The downloaded Gate build failed checksum verification.');
    await rename(partial, file);
  } finally { await rm(partial, { force: true }); }
  return { file, sha256: expected };
}

function uploadFile(ssh: Client, local: string, remote: string) {
  return new Promise<void>((resolve, reject) => {
    ssh.sftp((error, sftp) => {
      if (error) { reject(error); return; }
      const done = (failure?: Error) => { sftp.end(); if (failure) reject(failure); else resolve(); };
      pipeline(createReadStream(local), sftp.createWriteStream(remote, { mode: 0o600, flags: 'wx' })).then(() => done(), done);
    });
  });
}

export async function accountTarget(ssh: Client) {
  const [system, machine] = (await execRemote(ssh, 'uname -s; uname -m')).split('\n').map((line) => line.trim());
  const target = targets[system]?.[machine];
  if (!target) throw new AccountGateUnsupported(`Gate cannot run on ${system} ${machine}. Supported systems: Linux and macOS on x64 and arm64.`);
  return target;
}

export async function accountPaths(ssh: Client) {
  const home = await execRemote(ssh, 'printf %s "$HOME"');
  if (!posix.isAbsolute(home) || /[\r\n\0]/.test(home)) throw new Error('Invalid remote home directory.');
  const root = posix.join(home, '.gate/account-v1');
  const socket = posix.join(root, 'gate.sock');
  if (Buffer.byteLength(socket) >= 104) throw new Error('The remote home path is too long for a Gate socket.');
  return { root, socket, data: posix.join(root, 'data') };
}

async function identify(ssh: Client, socket: string, token: string): Promise<{ instanceId: string; release?: string; pid?: number }> {
  const gate = await socketJson<GateIdentity>(ssh, socket, token, '/api/gate');
  if (gate?.protocol !== accountProtocol || typeof gate.instanceId !== 'string') throw new Error('The account Gate did not identify itself.');
  const release = typeof gate.release === 'string' && validRelease(gate.release) ? gate.release : undefined;
  const pid = typeof gate.pid === 'number' && Number.isInteger(gate.pid) && gate.pid > 0 ? gate.pid : undefined;
  return { instanceId: gate.instanceId, release, pid };
}

// The tool-level flags survive visibility filters. Older account Gates with active filters omit hiddenBusy,
// so unfiltered activity cannot be confirmed synchronously without checking visibility/archived sessions.
type AccountMonitor = {
  servers?: {
    id?: string;
    tool?: string;
    compacting?: boolean;
    hasFilters?: boolean;
    hiddenBusy?: boolean;
    hiddenBusySessions?: string[];
    sessions?: { state?: string }[];
  }[];
};
type LegacyVisibility = { excludedDirectories?: unknown; archivedSessions?: unknown };
type LegacySessionDetail = {
  session?: { state?: unknown; compacting?: unknown };
  turnId?: unknown;
  requests?: unknown;
};

const isMissingSessionError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (/server not found|gate connection not found/i.test(message)) return false;
  return /\bnot found\b|\b404\b|no such|does not exist|no rollout found|thread not loaded|\bis archived\b|no longer available/i.test(message);
};

export interface LegacyHiddenCheck {
  unconfirmed: boolean;
  busySessionIds: string[];
}

// Legacy account Gates (before hiddenBusy) hide archived sessions and excluded directories from /api/monitor.
// When only archivedSessions are configured, each archived session can be verified read-only via its detail endpoint.
// Excluded directories have no read-only session listing on older Gates, so they remain unconfirmed until upgraded.
export async function inspectLegacyFilteredServer(
  serverId: string,
  readVisibility: (id: string) => Promise<LegacyVisibility | undefined>,
  readSession: (id: string, sessionId: string) => Promise<LegacySessionDetail | undefined>,
): Promise<LegacyHiddenCheck> {
  if (!serverId) return { unconfirmed: true, busySessionIds: [] };
  let visibility: LegacyVisibility | undefined;
  try { visibility = await readVisibility(serverId); } catch { return { unconfirmed: true, busySessionIds: [] }; }
  if (!visibility || !Array.isArray(visibility.excludedDirectories) || !Array.isArray(visibility.archivedSessions)) {
    return { unconfirmed: true, busySessionIds: [] };
  }
  if (visibility.excludedDirectories.length > 0) {
    return { unconfirmed: true, busySessionIds: [] };
  }
  const archivedIds: string[] = [];
  for (const entry of visibility.archivedSessions) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !id) return { unconfirmed: true, busySessionIds: [] };
    archivedIds.push(id);
  }
  if (!archivedIds.length) return { unconfirmed: false, busySessionIds: [] };
  const busySessionIds: string[] = [];
  let unconfirmed = false;
  for (let i = 0; i < archivedIds.length && !unconfirmed; i += 8) {
    const batch = archivedIds.slice(i, i + 8);
    await Promise.all(batch.map(async (sessionId) => {
      try {
        const detail = await readSession(serverId, sessionId);
        if (!detail) { unconfirmed = true; return; }
        const state = detail.session?.state;
        const isBusy = Boolean(detail.turnId) || Boolean(detail.session?.compacting) || typeof state !== 'string' || !state ||
          state === 'running' || state === 'waiting' ||
          (Array.isArray(detail.requests) && detail.requests.length > 0);
        if (isBusy) busySessionIds.push(sessionId);
      } catch (error) {
        if (!isMissingSessionError(error)) unconfirmed = true;
      }
    }));
  }
  return { unconfirmed, busySessionIds };
}

export function accountBusy(monitor: AccountMonitor | undefined) {
  if (!Array.isArray(monitor?.servers)) return true;
  return monitor.servers.some((server) => {
    if (!server || typeof server !== 'object') return true;
    if (server.compacting) return true;
    if (server.hiddenBusy) return true;
    if (Array.isArray(server.hiddenBusySessions) && server.hiddenBusySessions.length > 0) return true;
    if (server.hasFilters && typeof server.hiddenBusy !== 'boolean') return true;
    if (!Array.isArray(server.sessions)) return true;
    return server.sessions.some((session) => !session || typeof session.state !== 'string' || !session.state || session.state === 'running' || session.state === 'waiting');
  });
}
async function busy(ssh: Client, socket: string, token: string) {
  const monitor = await socketJson<AccountMonitor>(ssh, socket, token, '/api/monitor', 15_000);
  if (!Array.isArray(monitor?.servers)) return true;
  const legacyFiltered: string[] = [];
  for (const server of monitor.servers) {
    if (!server || typeof server !== 'object') return true;
    if (server.compacting) return true;
    if (server.hiddenBusy) return true;
    if (Array.isArray(server.hiddenBusySessions) && server.hiddenBusySessions.length > 0) return true;
    if (!Array.isArray(server.sessions)) return true;
    if (server.sessions.some((session) => !session || typeof session.state !== 'string' || !session.state || session.state === 'running' || session.state === 'waiting')) {
      return true;
    }
    if (server.hasFilters && typeof server.hiddenBusy !== 'boolean') {
      if (!server.id) return true;
      legacyFiltered.push(server.id);
    }
  }
  for (const serverId of legacyFiltered) {
    const check = await inspectLegacyFilteredServer(
      serverId,
      (id) => socketJson<LegacyVisibility>(ssh, socket, token, `/api/servers/${encodeURIComponent(id)}/visibility`, 10_000),
      (id, sessionId) => socketJson<LegacySessionDetail>(
        ssh, socket, token, `/api/servers/${encodeURIComponent(id)}/sessions/${encodeURIComponent(sessionId)}`, 10_000, 16 * 1024 * 1024,
      ),
    );
    if (check.unconfirmed || check.busySessionIds.length > 0) return true;
  }
  return false;
}

function runSh(ssh: Client, script: string, args: string[] = [], timeout = 20_000) {
  const rendered = args.length ? ' ' + args.map(quote).join(' ') : '';
  return execRemote(ssh, `/bin/sh -c ${quote(script)} _${rendered}`, timeout);
}

async function writeRemoteAtomic(ssh: Client, path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await runSh(ssh, `set -eu
umask 077
printf %s "$1" > "$2"
mv -f "$2" "$3"`, [content, temp, path]);
}

export function parseSocketOwner(output: string, mac: boolean): SocketOwner {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { state: 'unknown' };
  const gates: { pid: number; release?: string; launchd: boolean }[] = [];
  const unrelated: number[] = [];
  const unverified: number[] = [];
  const launchdOnly: number[] = [];
  let sawNone = false;
  let sawUnknown = false;
  for (const line of lines) {
    if (line === 'none') { sawNone = true; continue; }
    if (line === 'unknown') { sawUnknown = true; continue; }
    const parts = line.split(/\s+/);
    if (parts[0] === 'unrelated') {
      const pid = Number(parts[1]);
      if (Number.isInteger(pid) && pid > 0 && !unrelated.includes(pid)) unrelated.push(pid);
      continue;
    }
    if (parts[0] === 'unverified') {
      const pid = Number(parts[1]);
      if (Number.isInteger(pid) && pid > 0 && !unverified.includes(pid)) unverified.push(pid);
      continue;
    }
    if (parts[0] === 'launchd') {
      const pid = Number(parts[1]);
      if (Number.isInteger(pid) && pid > 0 && !launchdOnly.includes(pid)) launchdOnly.push(pid);
      continue;
    }
    if (parts[0] === 'gate') {
      const pid = Number(parts[1]);
      if (Number.isInteger(pid) && pid > 0 && !gates.some((entry) => entry.pid === pid)) {
        const release = parts[2] && parts[2] !== '-' && validRelease(parts[2]) ? parts[2] : undefined;
        gates.push({ pid, release, launchd: parts[3] === 'launchd' });
      }
      continue;
    }
    sawUnknown = true;
  }
  // On Linux only listening socket owners are reported, so any unrelated or unknown owner blocks verification/stopping.
  // On macOS lsof includes connected clients (e.g. sshd), so a verified Gate owner takes precedence.
  if (!mac && unrelated.length) return { state: 'unrelated', pids: unrelated };
  if (!mac && sawUnknown) return { state: 'unknown' };
  if (gates.length) {
    const pids = gates.map((entry) => entry.pid);
    const release = gates.length === 1 ? gates[0].release : undefined;
    const otherLaunchdPid = mac ? launchdOnly.find((pid) => !pids.includes(pid)) : undefined;
    return {
      state: 'gate',
      pids,
      release,
      launchdManaged: mac ? gates.every((entry) => entry.launchd) && !otherLaunchdPid : undefined,
      ...(otherLaunchdPid ? { otherLaunchdPid } : {}),
    };
  }
  const unverifiedPids = [...new Set([...launchdOnly, ...unverified])];
  if (unverifiedPids.length) return { state: 'unverified', pids: unverifiedPids };
  if (unrelated.length) return { state: 'unrelated', pids: unrelated };
  if (sawUnknown) return { state: 'unknown' };
  if (sawNone) return { state: 'none' };
  return { state: 'unknown' };
}

const linuxInspectFunctions = `
listening_inodes() {
  GATE_S1="$1" GATE_S2="$2" awk 'NR > 1 {
    p = $0
    for (i = 1; i <= 7; i++) sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "", p)
    if ($4 == "00010000" && $6 == "01" && (p == ENVIRON["GATE_S1"] || p == ENVIRON["GATE_S2"])) print $7
  }' /proc/net/unix 2>/dev/null
}
has_inode() {
  ls -l "/proc/$1/fd" 2>/dev/null | GATE_INODES="$2" awk '
    BEGIN { n = split(ENVIRON["GATE_INODES"], a, /[[:space:]]+/) }
    { for (i = 1; i <= n; i++) if (a[i] != "" && index($0, "socket:[" a[i] "]")) { found = 1; exit } }
    END { exit(found ? 0 : 1) }
  '
}
inspect_linux_socket() {
  root="$1"
  sock="$2"
  my_uid=$(id -u)
  real_sock=$(readlink -f "$sock" 2>/dev/null || printf %s "$sock")

  classify_linux_pid() {
    p="$1"
    uid=$(awk '$1 == "Uid:" { print $2; exit }' "/proc/$p/status" 2>/dev/null || true)
    if [ "$uid" != "$my_uid" ]; then
      printf 'unrelated %s\\n' "$p"
      return 0
    fi
    rel=$(tr '\\0' '\\n' < "/proc/$p/cmdline" 2>/dev/null | GATE_PRE="$root/releases/" GATE_SUF="/server/dist/index.js" awk '
      BEGIN { pre = ENVIRON["GATE_PRE"]; suf = ENVIRON["GATE_SUF"]; plen = length(pre); slen = length(suf) }
      substr($0, 1, plen) == pre && length($0) > plen + slen && substr($0, length($0) - slen + 1) == suf {
        r = substr($0, plen + 1, length($0) - plen - slen)
        if (index(r, "/") == 0) { print r; exit }
      }
    ')
    env_ok=$(tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | GATE_S1="$sock" GATE_S2="$real_sock" awk '
      $0 == "GATE_ACCOUNT=1" { acc = 1 }
      $0 == ("GATE_SOCKET=" ENVIRON["GATE_S1"]) || $0 == ("GATE_SOCKET=" ENVIRON["GATE_S2"]) { sock = 1 }
      END { if (acc && sock) print "ok" }
    ')
    if [ -n "$rel" ] && [ "$env_ok" = "ok" ]; then
      printf 'gate %s %s\\n' "$p" "$rel"
    else
      printf 'unrelated %s\\n' "$p"
    fi
  }

  check_pid_file_unverified() {
    pid_file=$(tr -d ' \\t\\r\\n' < "$root/gate.pid" 2>/dev/null || true)
    case "$pid_file" in ''|*[!0-9]*) return 1 ;; esac
    [ "$pid_file" != "$$" ] || return 1
    kill -0 "$pid_file" 2>/dev/null || return 1
    state=$(awk '$1 == "State:" { print $2; exit }' "/proc/$pid_file/status" 2>/dev/null || true)
    [ "$state" != "Z" ] || return 1
    case "$(classify_linux_pid "$pid_file")" in
      gate\\ *) printf 'unverified %s\\n' "$pid_file"; return 0 ;;
    esac
    return 1
  }

  if [ ! -e "$sock" ]; then
    check_pid_file_unverified || echo none
    return 0
  fi
  [ -S "$sock" ] || { echo unknown; return 0; }
  [ -r /proc/net/unix ] || { echo unknown; return 0; }
  inodes=$(listening_inodes "$sock" "$real_sock")
  if [ -z "$inodes" ]; then
    check_pid_file_unverified || echo none
    return 0
  fi

  pids=""
  add_pid() {
    case " $pids " in
      *" $1 "*) ;;
      *) pids="\${pids:+$pids }$1" ;;
    esac
  }
  unmatched_inodes() {
    for ino in $inodes; do
      found=0
      for p in $pids; do
        if [ -d "/proc/$p/fd" ] && has_inode "$p" "$ino"; then
          found=1
          break
        fi
      done
      [ "$found" = "1" ] || printf '%s\\n' "$ino"
    done
  }

  ss_bin=$(command -v ss 2>/dev/null || true)
  [ -n "$ss_bin" ] || [ ! -x /usr/sbin/ss ] || ss_bin=/usr/sbin/ss
  [ -n "$ss_bin" ] || [ ! -x /sbin/ss ] || ss_bin=/sbin/ss
  if [ -n "$ss_bin" ]; then
    for cand in $("$ss_bin" -xlpn 2>/dev/null | GATE_INODES="$inodes" awk '
      BEGIN { n = split(ENVIRON["GATE_INODES"], a, /[[:space:]]+/) }
      {
        hit = 0
        for (i = 1; i <= n; i++) if (a[i] != "" && index(" " $0 " ", " " a[i] " ")) { hit = 1; break }
        if (!hit) next
        while (match($0, /pid=[0-9]+/)) {
          print substr($0, RSTART + 4, RLENGTH - 4)
          $0 = substr($0, RSTART + RLENGTH)
        }
      }
    '); do
      case "$cand" in ''|*[!0-9]*) continue ;; esac
      [ "$cand" != "$$" ] || continue
      if [ -d "/proc/$cand/fd" ] && has_inode "$cand" "$inodes"; then
        add_pid "$cand"
      fi
    done
  fi

  if [ -z "$ss_bin" ] || [ -n "$(unmatched_inodes)" ]; then
    for cand in $(
      for d in /proc/[0-9]*/fd; do
        [ -r "$d" ] || continue
        printf 'PID %s\\n' "$d"
        ls -l "$d" 2>/dev/null
      done | GATE_INODES="$inodes" awk '
        BEGIN { n = split(ENVIRON["GATE_INODES"], a, /[[:space:]]+/) }
        $1 == "PID" { split($2, b, "/"); pid = b[3]; next }
        { for (i = 1; i <= n; i++) if (a[i] != "" && index($0, "socket:[" a[i] "]")) { print pid; break } }
      '
    ); do
      case "$cand" in ''|*[!0-9]*) continue ;; esac
      [ "$cand" != "$$" ] || continue
      add_pid "$cand"
    done
  fi

  [ -n "$pids" ] || { echo unknown; return 0; }
  [ -z "$(unmatched_inodes)" ] || echo unknown

  for p in $pids; do
    classify_linux_pid "$p"
  done
}
`;

const macInspectFunctions = `
inspect_mac_socket() {
  root="$1"
  sock="$2"
  label="$3"
  my_uid=$(id -u)
  launchd_pid=$(launchctl print "gui/$my_uid/$label" 2>/dev/null | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[0-9]+$/ { print $3; exit }')

  classify_mac_pid() {
    p="$1"
    line=$(ps -ww -o uid=,command= -p "$p" 2>/dev/null || true)
    [ -n "$line" ] || return 1
    parsed=$(printf '%s\\n' "$line" | GATE_UID="$my_uid" GATE_PRE="$root/releases/" GATE_SUF="/server/dist/index.js" awk '
      {
        if ($1 != ENVIRON["GATE_UID"]) { print "unrelated"; exit }
        pre = ENVIRON["GATE_PRE"]; suf = ENVIRON["GATE_SUF"]
        idx = index($0, pre)
        if (idx > 0) {
          rest = substr($0, idx + length(pre))
          end = index(rest, suf)
          if (end > 1) {
            rel = substr(rest, 1, end - 1)
            after = substr(rest, end + length(suf), 1)
            if (rel !~ /[\\/[:space:]]/ && (after == "" || after ~ /[[:space:]]/)) {
              print "gate " rel
              exit
            }
          }
        }
        print "unrelated"
      }
    ')
    case "$parsed" in
      gate\\ *)
        rel=\${parsed#gate }
        if [ -n "$launchd_pid" ] && [ "$p" = "$launchd_pid" ]; then
          printf 'gate %s %s launchd\\n' "$p" "$rel"
        else
          printf 'gate %s %s\\n' "$p" "$rel"
        fi
        ;;
      *)
        printf 'unrelated %s\\n' "$p"
        ;;
    esac
  }

  if [ ! -e "$sock" ]; then
    if [ -n "$launchd_pid" ] && kill -0 "$launchd_pid" 2>/dev/null; then
      printf 'launchd %s\\n' "$launchd_pid"
      return 0
    fi
    echo none
    return 0
  fi
  [ -S "$sock" ] || { echo unknown; return 0; }
  lsof_bin=$(command -v lsof 2>/dev/null || true)
  [ -n "$lsof_bin" ] || [ ! -x /usr/sbin/lsof ] || lsof_bin=/usr/sbin/lsof
  [ -n "$lsof_bin" ] || { echo unknown; return 0; }

  real_dir=$(cd "$(dirname "$sock")" 2>/dev/null && pwd -P || true)
  real_sock="$sock"
  [ -z "$real_dir" ] || real_sock="$real_dir/$(basename "$sock")"
  pids=$("$lsof_bin" -nP -Fp -- "$sock" 2>/dev/null | sed -n 's/^p//p')
  if [ -z "$pids" ] && [ "$real_sock" != "$sock" ]; then
    pids=$("$lsof_bin" -nP -Fp -- "$real_sock" 2>/dev/null | sed -n 's/^p//p')
  fi
  if [ -z "$pids" ]; then
    if [ -n "$launchd_pid" ] && kill -0 "$launchd_pid" 2>/dev/null; then
      printf 'launchd %s\\n' "$launchd_pid"
      return 0
    fi
    echo none
    return 0
  fi

  seen=""
  matched=0
  saw_launchd=0
  for p in $pids; do
    case "$p" in ''|*[!0-9]*) continue ;; esac
    case " $seen " in *" $p "*) continue ;; esac
    seen="$seen $p"
    [ "$p" != "$launchd_pid" ] || saw_launchd=1
    if classify_mac_pid "$p"; then matched=1; fi
  done
  if [ "$saw_launchd" = "0" ] && [ -n "$launchd_pid" ] && kill -0 "$launchd_pid" 2>/dev/null; then
    printf 'launchd %s\\n' "$launchd_pid"
    matched=1
  fi
  [ "$matched" = "1" ] || echo unknown
}
`;

export async function inspectSocketOwner(ssh: Client, root: string, socket: string, mac: boolean): Promise<SocketOwner> {
  const output = mac
    ? await runSh(ssh, `set -u\n${macInspectFunctions}\ninspect_mac_socket "$1" "$2" "$3"`, [root, socket, accountLabel])
    : await runSh(ssh, `set -u\n${linuxInspectFunctions}\ninspect_linux_socket "$1" "$2"`, [root, socket]);
  return parseSocketOwner(output, mac);
}

async function stopLinuxSocketOwner(ssh: Client, root: string, socket: string, expectedPid: number, stopTimeoutMs: number) {
  const attempts = Math.max(1, Math.ceil(stopTimeoutMs / 250));
  await runSh(ssh, `set -u
${linuxInspectFunctions}
root="$1"
sock="$2"
expected_pid="$3"
attempts="$4"
out=$(inspect_linux_socket "$root" "$sock")
gate_pids=""
unrelated_pids=""
saw_unknown=0
while IFS=' ' read -r kind pid _rest; do
  [ -n "$kind" ] || continue
  case "$kind" in
    none) ;;
    unknown) saw_unknown=1 ;;
    unrelated) unrelated_pids="\${unrelated_pids:+$unrelated_pids }$pid" ;;
    gate) gate_pids="\${gate_pids:+$gate_pids }$pid" ;;
    *) saw_unknown=1 ;;
  esac
done <<EOF
$out
EOF
if [ -n "$unrelated_pids" ]; then
  echo "Refusing to stop unrelated process ($unrelated_pids) listening on $sock." >&2
  exit 1
fi
if [ "$saw_unknown" = "1" ]; then
  echo "Could not identify the account Gate process listening on $sock." >&2
  exit 1
fi
if [ -z "$gate_pids" ]; then
  echo "Account Gate listener on $sock changed from pid $expected_pid; refusing to stop." >&2
  exit 1
fi
gate_count=0
for p in $gate_pids; do gate_count=$((gate_count + 1)); done
if [ "$gate_count" -gt 1 ]; then
  echo "Multiple account Gate processes ($gate_pids) match $sock; refusing to stop them automatically." >&2
  exit 1
fi
if [ "$gate_pids" != "$expected_pid" ]; then
  echo "Account Gate listener on $sock changed from pid $expected_pid to pid $gate_pids; refusing to stop." >&2
  exit 1
fi
kill -TERM "$expected_pid" 2>/dev/null || true
real_sock=$(readlink -f "$sock" 2>/dev/null || printf %s "$sock")
is_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  state=$(awk '$1 == "State:" { print $2; exit }' "/proc/$1/status" 2>/dev/null || true)
  [ "$state" != "Z" ]
}
i=0
while [ "$i" -lt "$attempts" ]; do
  alive=0
  if is_alive "$expected_pid"; then alive=1; fi
  inodes=$(listening_inodes "$sock" "$real_sock")
  if [ "$alive" = "0" ] && [ -z "$inodes" ]; then exit 0; fi
  sleep 0.25
  i=$((i + 1))
done
echo "The previous account Gate (pid $expected_pid) did not stop." >&2
exit 1`, [root, socket, String(expectedPid), String(attempts)], Math.max(20_000, stopTimeoutMs + 10_000));
}

export async function stopMacOrphanSocketOwner(ssh: Client, root: string, socket: string, expectedPid: number, stopTimeoutMs: number) {
  const attempts = Math.max(1, Math.ceil(stopTimeoutMs / 250));
  await runSh(ssh, `set -u
${macInspectFunctions}
root="$1"
sock="$2"
label="$3"
expected_pid="$4"
attempts="$5"
out=$(inspect_mac_socket "$root" "$sock" "$label")
gate_pids=""
orphan_pids=""
launchd_other=""
managed=0
gate_count=0
while IFS=' ' read -r kind pid _rel mode; do
  [ -n "$kind" ] || continue
  case "$kind" in
    gate)
      gate_pids="\${gate_pids:+$gate_pids }$pid"
      gate_count=$((gate_count + 1))
      if [ "$mode" = "launchd" ]; then managed=1
      else orphan_pids="\${orphan_pids:+$orphan_pids }$pid"
      fi
      ;;
    launchd)
      launchd_other="\${launchd_other:+$launchd_other }$pid"
      ;;
  esac
done <<EOF
$out
EOF
if [ -n "$launchd_other" ]; then
  echo "launchd manages pid $launchd_other outside socket ownership on $sock; refusing to stop automatically." >&2
  exit 1
fi
if [ "$gate_count" -gt 1 ]; then
  echo "Multiple account Gate processes ($gate_pids) match $sock; refusing to stop them automatically." >&2
  exit 1
fi
if [ "$managed" = "1" ] || [ -z "$orphan_pids" ] || [ "$orphan_pids" != "$expected_pid" ]; then
  echo "Account Gate listener on $sock changed from orphan pid $expected_pid; refusing to stop." >&2
  exit 1
fi
kill -TERM "$expected_pid" 2>/dev/null || true
i=0
while [ "$i" -lt "$attempts" ]; do
  if ! kill -0 "$expected_pid" 2>/dev/null; then exit 0; fi
  sleep 0.25
  i=$((i + 1))
done
echo "The previous account Gate (pid $expected_pid) did not stop." >&2
exit 1`, [root, socket, accountLabel, String(expectedPid), String(attempts)], Math.max(20_000, stopTimeoutMs + 10_000));
}

export async function launchMacAccountGate(ssh: Client, root: string, socket: string, start: string, expectedLaunchdPid?: number) {
  const plist = posix.join(posix.dirname(posix.dirname(root)), 'Library/LaunchAgents', accountLabel + '.plist');
  const temp = `${plist}.${randomUUID()}`;
  await runSh(ssh, `set -u
umask 077
${macInspectFunctions}
root="$1"
sock="$2"
label="$3"
expected_pid="$4"
plist="$5"
temp="$6"
out=$(inspect_mac_socket "$root" "$sock" "$label")
gate_pids=""
launchd_other=""
managed=0
gate_count=0
while IFS=' ' read -r kind pid _rel mode; do
  [ -n "$kind" ] || continue
  case "$kind" in
    gate)
      gate_pids="\${gate_pids:+$gate_pids }$pid"
      gate_count=$((gate_count + 1))
      if [ "$mode" = "launchd" ]; then managed=1; fi
      ;;
    launchd)
      launchd_other="\${launchd_other:+$launchd_other }$pid"
      ;;
  esac
done <<EOF
$out
EOF
domain="gui/$(id -u)"
cur_pid=$(launchctl print "$domain/$label" 2>/dev/null | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[0-9]+$/ { print $3; exit }')
if [ -n "$expected_pid" ]; then
  if [ -n "$launchd_other" ] || [ "$gate_count" -ne 1 ] || [ "$managed" != "1" ] || [ "$gate_pids" != "$expected_pid" ] || [ "$cur_pid" != "$expected_pid" ]; then
    echo "Account Gate listener on $sock changed from launchd pid $expected_pid; refusing to restart via launchctl." >&2
    exit 1
  fi
else
  if [ "$out" != "none" ] || { [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; }; then
    echo "Account Gate state on $sock changed before start; refusing to launch via launchctl." >&2
    exit 1
  fi
fi
set -e
mkdir -p "$(dirname "$plist")"
cat > "$temp" <<'GATE_PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${accountLabel}</string>
<key>ProgramArguments</key><array><string>${xml(start)}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>
GATE_PLIST
plutil -lint "$temp" >/dev/null && mv "$temp" "$plist"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl kickstart -k "$domain/$label"
else
  launchctl bootstrap "$domain" "$plist"
fi`, [root, socket, accountLabel, expectedLaunchdPid ? String(expectedLaunchdPid) : '', plist, temp]);
}

function startScript(root: string, data: string, socket: string, runtimeBin: string) {
  return `#!/bin/sh
umask 077
cd "$HOME" || exit 1
# launchd starts agents without SHELL; tool lookup needs the user's login shell.
if [ -z "\${SHELL:-}" ]; then
  SHELL=$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{print $2}')
  [ -n "$SHELL" ] || SHELL=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)
  export SHELL="\${SHELL:-/bin/sh}"
fi
release="\${1:-}"
pid_file="\${2:-}"
if [ -z "$release" ]; then
  if [ -f ${quote(root + '/release.next')} ]; then
    release=$(cat ${quote(root + '/release.next')} 2>/dev/null || true)
    [ -n "$pid_file" ] || pid_file=${quote(root + '/gate.pid.next')}
  else
    release=$(cat ${quote(root + '/release')} 2>/dev/null || true)
    [ -n "$pid_file" ] || pid_file=${quote(root + '/gate.pid')}
  fi
fi
[ -n "$release" ] || { echo 'Missing account Gate release.' >&2; exit 1; }
runtime=${quote(runtimeBin)}
[ -x "$runtime" ] || runtime=${quote(root + '/releases/')}"$release/runtime"
exec env GATE_DATA_DIR=${quote(data)} GATE_SOCKET=${quote(socket)} GATE_ACCOUNT=1 GATE_ACCOUNT_RELEASE="$release" GATE_PID_FILE="$pid_file" GATE_PREVIEW_PORT=off \\
  "$runtime" --smol ${quote(root + '/releases/')}"$release/server/dist/index.js" >>${quote(root + '/gate.log')} 2>&1
`;
}

async function syncMetadata(ssh: Client, root: string, recordedRelease: string, recordedPid: string, actualRelease?: string, actualPid?: number) {
  if (actualRelease && actualRelease !== recordedRelease) {
    await writeRemoteAtomic(ssh, posix.join(root, 'release'), actualRelease);
  }
  if (actualPid && String(actualPid) !== recordedPid) {
    await writeRemoteAtomic(ssh, posix.join(root, 'gate.pid'), `${actualPid}\n`);
  }
}

// Reuse a running Gate on the parent's build, otherwise install that build when it is missing and start it
// detached from SSH. An older running build keeps serving until it is idle.
export async function deployAccountGate(
  ssh: Client,
  options: {
    cacheDir?: string;
    known?: Pick<AccountGate, 'token'>;
    installDir?: string;
    startupTimeoutMs?: number;
    stopTimeoutMs?: number;
    beforeStop?: () => boolean | Promise<boolean>;
  } = {},
) {
  const target = await accountTarget(ssh);
  const mac = target.startsWith('darwin-');
  const { root, socket, data } = await accountPaths(ssh);
  if (mac) await execRemote(ssh, `launchctl print "gui/$(id -u)" >/dev/null 2>&1 || { echo 'Sign in to the Mac desktop with this SSH account, then retry.' >&2; exit 1; }`);
  const localInstall = (ssh as unknown) instanceof LocalClient ? await localStandaloneRoot(target, options.installDir) : undefined;
  const archive = localInstall ? undefined : await standaloneArchive(target, options.cacheDir ?? join(homedir(), '.gate/cache/standalone'), { installDir: options.installDir });
  const release = localInstall ? await localInstallRelease(localInstall) : archive!.sha256.slice(0, 16);
  const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
  const stopTimeoutMs = options.stopTimeoutMs ?? 10_000;

  const recordedRelease = await execRemote(ssh, `cat ${quote(posix.join(root, 'release'))} 2>/dev/null || true`);
  const recordedPid = await execRemote(ssh, `cat ${quote(posix.join(root, 'gate.pid'))} 2>/dev/null || true`);
  const saved = options.known?.token || await execRemote(ssh, `cat ${quote(data + '/token')} 2>/dev/null || true`);
  let current: { instanceId: string; release?: string; pid?: number } | undefined;
  let identifyError: Error | undefined;
  if (saved) {
    try { current = await identify(ssh, socket, saved); } catch (error) { identifyError = error as Error; }
  }

  let owner: SocketOwner | undefined;
  let listener: VerifiedListener | undefined;
  let actualRelease = '';
  const nextReleaseFile = posix.join(root, 'release.next');
  const nextPidFile = posix.join(root, 'gate.pid.next');
  const cleanupStaged = () => execRemote(ssh, `rm -f ${quote(nextPidFile)}${mac ? ` ${quote(nextReleaseFile)}` : ''}`).catch(() => {});

  if (current) {
    if (current.release === release) {
      await syncMetadata(ssh, root, recordedRelease, recordedPid, release, current.pid).catch(() => {});
      await cleanupStaged();
      return { socket, token: saved, instanceId: current.instanceId, release };
    }
    owner = await inspectSocketOwner(ssh, root, socket, mac);
    listener = verifiedListener(owner);
    if (!listener) {
      throw unverifiedOwnerError(owner, socket, 'update');
    }
    const verifiedRelease = current.release || listener.release;
    actualRelease = verifiedRelease;
    if (!current.release && listener.release === release) {
      await syncMetadata(ssh, root, recordedRelease, recordedPid, release, listener.pid).catch(() => {});
      await cleanupStaged();
      return { socket, token: saved, instanceId: current.instanceId, release };
    }
    if (mac && listener.otherLaunchdPid) {
      throw new Error(`launchd manages pid ${listener.otherLaunchdPid} while ${socket} is owned by pid ${listener.pid}; refusing to restart via launchctl.`);
    }
    await syncMetadata(ssh, root, recordedRelease, recordedPid, verifiedRelease, current.pid ?? listener.pid).catch(() => {});
    await cleanupStaged();
    if (await busy(ssh, socket, saved).catch(() => true)) {
      return { socket, token: saved, instanceId: current.instanceId, release: actualRelease, outdated: true };
    }
  } else {
    // Before starting or restarting, verify no live account Gate or unidentifiable process owns the socket.
    owner = await inspectSocketOwner(ssh, root, socket, mac);
    if (owner.state !== 'none') {
      const detail = identifyError ? `: ${identifyError.message}` : '';
      throw unverifiedOwnerError(owner, socket, 'start', detail);
    }
  }

  const directory = posix.join(root, 'releases', release);
  const runtimeBin = posix.join(root, 'bin', 'gate-runtime');
  await execRemote(ssh, `umask 077 && mkdir -p ${quote(root + '/releases')} ${quote(root + '/bin')} ${quote(data)} && chmod 700 ${quote(root)}`);
  if (await execRemote(ssh, `test -x ${quote(directory + '/runtime')} && echo ok || true`) !== 'ok') {
    if (localInstall) {
      // Copy directly from this machine's standalone installation without downloading or re-archiving.
      const tmp = join(root, 'releases', `unpack.${randomUUID()}`);
      await mkdir(tmp, { recursive: true, mode: 0o700 });
      try {
        for (const entry of standaloneEntries) {
          const src = join(localInstall, entry);
          if (existsSync(src)) await cp(src, join(tmp, entry), { recursive: true, verbatimSymlinks: true });
        }
        await execRemote(ssh, `${quote(posix.join(tmp, 'runtime'))} --version >/dev/null`, 30_000);
        await rename(tmp, directory);
      } catch (error) {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    } else {
      const upload = posix.join(root, `upload.${randomUUID()}.tar.gz`);
      try {
        await uploadFile(ssh, archive!.file, upload);
        await execRemote(ssh, `set -eu
umask 077
actual=$( (sha256sum ${quote(upload)} 2>/dev/null || shasum -a 256 ${quote(upload)}) | cut -d' ' -f1)
[ "$actual" = ${quote(archive!.sha256)} ] || { echo 'The uploaded Gate build failed checksum verification.' >&2; exit 1; }
tmp=$(mktemp -d ${quote(root + '/releases/unpack.XXXXXX')})
trap 'rm -rf "$tmp"' EXIT
tar -xzf ${quote(upload)} -C "$tmp"
"$tmp/runtime" --version >/dev/null
mv "$tmp" ${quote(directory)}
trap - EXIT`, 120_000);
      } finally { await execRemote(ssh, `rm -f ${quote(upload)}`).catch(() => {}); }
    }
  }
  // Keep a stable executable path across Gate updates so macOS TCC privacy permissions stay bound to one entry.
  // Only replace gate-runtime when the bundled Bun binary actually changes.
  await execRemote(ssh, `set -eu
umask 077
src=${quote(directory + '/runtime')}
dst=${quote(runtimeBin)}
src_sum=$( (sha256sum "$src" 2>/dev/null || shasum -a 256 "$src") | cut -d' ' -f1)
dst_sum=$([ -x "$dst" ] && (sha256sum "$dst" 2>/dev/null || shasum -a 256 "$dst") | cut -d' ' -f1 || true)
if [ "$src_sum" != "$dst_sum" ]; then
  cp "$src" "$dst.new"
  chmod 700 "$dst.new"
  mv -f "$dst.new" "$dst"
fi`, 30_000);

  const start = posix.join(root, 'start.sh');
  const scriptContent = startScript(root, data, socket, runtimeBin);
  await runSh(ssh, `set -eu
umask 077
printf %s "$1" > "$2"
chmod 700 "$2"
mv -f "$2" "$3"`, [scriptContent, `${start}.${randomUUID()}.new`, start]);

  if (current) {
    // Hold new team dispatches before the final busy check so nothing sneaks in right before stopping the old Gate.
    if (options.beforeStop && !(await options.beforeStop())) {
      return { socket, token: saved, instanceId: current.instanceId, release: actualRelease, outdated: true };
    }
    // Re-check busy after upload/unpack and holding new starts so active conversations are never interrupted.
    if (await busy(ssh, socket, saved).catch(() => true)) {
      return { socket, token: saved, instanceId: current.instanceId, release: actualRelease, outdated: true };
    }
    if (!mac) {
      await stopLinuxSocketOwner(ssh, root, socket, listener!.pid, stopTimeoutMs);
    } else if (listener && !listener.launchdManaged) {
      await stopMacOrphanSocketOwner(ssh, root, socket, listener.pid, stopTimeoutMs);
    }
  } else {
    // Re-check right before starting: a stopped Gate (e.g. macOS launchd KeepAlive) may have recovered
    // while the new build was being uploaded/unpacked. Never forcibly interrupt a recovered process.
    const latestOwner = await inspectSocketOwner(ssh, root, socket, mac);
    if (latestOwner.state === 'gate') {
      const recoveredToken = saved || await execRemote(ssh, `cat ${quote(data + '/token')} 2>/dev/null || true`);
      const recovered = recoveredToken ? await identify(ssh, socket, recoveredToken).catch(() => undefined) : undefined;
      if (recovered) {
        if (recovered.release === release) {
          await syncMetadata(ssh, root, recordedRelease, recordedPid, release, recovered.pid).catch(() => {});
          await cleanupStaged();
          return { socket, token: recoveredToken, instanceId: recovered.instanceId, release };
        }
        const recoveredListener = verifiedListener(latestOwner);
        if (!recoveredListener) {
          throw unverifiedOwnerError(latestOwner, socket, 'update');
        }
        const verifiedRelease = recovered.release || recoveredListener.release;
        const recoveredPid = recovered.pid ?? recoveredListener.pid;
        await syncMetadata(ssh, root, recordedRelease, recordedPid, verifiedRelease, recoveredPid).catch(() => {});
        await cleanupStaged();
        if (!recovered.release && recoveredListener.release === release) {
          return { socket, token: recoveredToken, instanceId: recovered.instanceId, release };
        }
        return { socket, token: recoveredToken, instanceId: recovered.instanceId, release: verifiedRelease, outdated: true };
      }
      throw new Error(`Account Gate (pid ${latestOwner.pids.join(', ')}) recovered on ${socket} during update preparation but did not respond. Leaving it untouched to retry later.`);
    }
    if (latestOwner.state !== 'none') {
      throw unverifiedOwnerError(latestOwner, socket, 'start');
    }
  }

  try {
    await execRemote(ssh, `rm -f ${quote(nextPidFile)}`).catch(() => {});
    if (mac) {
      await writeRemoteAtomic(ssh, nextReleaseFile, release);
      await launchMacAccountGate(ssh, root, socket, start, current && listener?.launchdManaged ? listener.pid : undefined);
    } else {
      await execRemote(ssh, `setsid -f ${quote(start)} ${quote(release)} ${quote(nextPidFile)} </dev/null >/dev/null 2>&1`);
    }

    let token = '';
    let failure: Error | undefined;
    const pollAttempts = Math.max(1, Math.ceil(startupTimeoutMs / 250));
    for (let attempt = 0; attempt < pollAttempts; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      token ||= await execRemote(ssh, `cat ${quote(data + '/token')} 2>/dev/null || true`);
      if (!token) continue;
      let started: { instanceId: string; release?: string; pid?: number } | undefined;
      try { started = await identify(ssh, socket, token); } catch (error) { failure = error as Error; }
      if (!started) continue;
      let startedPid = started.pid;
      if (started.release !== release) {
        if (started.release) {
          failure = new Error(`Account Gate on ${socket} responded with release ${started.release} instead of ${release}.`);
          continue;
        }
        const startedOwner = await inspectSocketOwner(ssh, root, socket, mac).catch(() => ({ state: 'unknown' as const }));
        const startedListener = verifiedListener(startedOwner);
        if (!startedListener || startedListener.release !== release) {
          failure = new Error(startedListener
            ? `Account Gate on ${socket} is running release ${startedListener.release} instead of ${release}.`
            : unverifiedOwnerError(startedOwner, socket, 'update').message);
          continue;
        }
        startedPid ??= startedListener.pid;
      }
      if (mac) {
        await execRemote(ssh, `mv -f ${quote(nextReleaseFile)} ${quote(posix.join(root, 'release'))}`);
      } else {
        await writeRemoteAtomic(ssh, posix.join(root, 'release'), release);
      }
      if (startedPid) {
        await writeRemoteAtomic(ssh, posix.join(root, 'gate.pid'), `${startedPid}\n`);
        await execRemote(ssh, `rm -f ${quote(nextPidFile)}`).catch(() => {});
      } else {
        await execRemote(ssh, `[ -f ${quote(nextPidFile)} ] && mv -f ${quote(nextPidFile)} ${quote(posix.join(root, 'gate.pid'))} || true`).catch(() => {});
      }
      const keepPrevious = actualRelease || (recordedRelease && recordedRelease !== release ? recordedRelease : release);
      // Keep the release that was running before as a rollback point and remove older ones.
      await runSh(ssh, `cd "$1" && for entry in *; do
  case "$entry" in "$2"|"$3"|unpack.*) ;; *) rm -rf -- "$entry" ;; esac
done`, [posix.join(root, 'releases'), release, keepPrevious]).catch(() => {});
      return { socket, token, instanceId: started.instanceId, release, restarted: true };
    }
    const log = await execRemote(ssh, `tail -n 5 ${quote(root + '/gate.log')} 2>/dev/null || true`).catch(() => '');
    const details = [failure?.message, log].filter(Boolean).join(' ');
    throw new Error(`The account Gate did not start. ${details}`.trim());
  } catch (error) {
    await cleanupStaged();
    throw error;
  }
}

// Earlier Gates ran a separate Mac desktop child for Antigravity and Claude Code. The account Gate replaces it,
// so stop its LaunchAgent once the account's connections have moved. Its files stay in place.
export async function retireDesktopChild(ssh: Client) {
  await execRemote(ssh, `[ "$(uname -s)" = Darwin ] || exit 0
label=com.marukohe.gate.desktop.v1
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$label.plist"`);
}
