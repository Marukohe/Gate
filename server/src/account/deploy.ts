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
export interface AccountGate { socket: string; token: string; instanceId: string; release: string;
  // Set when an older build kept running because a conversation on it was busy.
  outdated?: boolean }
type Archive = { file: string; sha256: string };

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

async function identify(ssh: Client, socket: string, token: string, release: string): Promise<AccountGate> {
  const gate = await socketJson<{ protocol?: number; instanceId?: string }>(ssh, socket, token, '/api/gate');
  if (gate?.protocol !== accountProtocol || typeof gate.instanceId !== 'string') throw new Error('The account Gate did not identify itself.');
  return { socket, token, instanceId: gate.instanceId, release };
}

// The tool-level flag survives visibility filters. Older account Gates only report session states.
type AccountMonitor = { servers: { compacting?: boolean; sessions?: { state?: string }[] }[] };
export function accountBusy({ servers }: AccountMonitor) {
  return servers.some(server => server.compacting || server.sessions?.some(session => session.state === 'running' || session.state === 'waiting'));
}
async function busy(ssh: Client, socket: string, token: string) {
  return accountBusy(await socketJson<AccountMonitor>(ssh, socket, token, '/api/monitor', 15_000));
}

async function stop(ssh: Client, root: string, socket: string) {
  await execRemote(ssh, `pid=$(cat ${quote(root + '/gate.pid')} 2>/dev/null) || exit 0
case "$pid" in ''|*[!0-9]*) exit 0 ;; esac
kill "$pid" 2>/dev/null || exit 0
for attempt in $(seq 1 40); do [ -S ${quote(socket)} ] || exit 0; sleep 0.25; done
echo 'The previous account Gate did not stop.' >&2; exit 1`, 20_000);
}

// Reuse a running Gate on the parent's build, otherwise install that build when it is missing and start it
// detached from SSH. An older running build keeps serving until it is idle.
export async function deployAccountGate(ssh: Client, options: { cacheDir?: string; known?: Pick<AccountGate, 'token'>; installDir?: string } = {}) {
  const target = await accountTarget(ssh);
  const mac = target.startsWith('darwin-');
  const { root, socket, data } = await accountPaths(ssh);
  if (mac) await execRemote(ssh, `launchctl print "gui/$(id -u)" >/dev/null 2>&1 || { echo 'Sign in to the Mac desktop with this SSH account, then retry.' >&2; exit 1; }`);
  const localInstall = (ssh as unknown) instanceof LocalClient ? await localStandaloneRoot(target, options.installDir) : undefined;
  const archive = localInstall ? undefined : await standaloneArchive(target, options.cacheDir ?? join(homedir(), '.gate/cache/standalone'), { installDir: options.installDir });
  const release = localInstall ? await localInstallRelease(localInstall) : archive!.sha256.slice(0, 16);
  const running = await execRemote(ssh, `cat ${quote(posix.join(root, 'release'))} 2>/dev/null || true`);
  const saved = options.known?.token || await execRemote(ssh, `cat ${quote(data + '/token')} 2>/dev/null || true`);
  const current = saved ? await identify(ssh, socket, saved, running).catch(() => undefined) : undefined;
  if (current) {
    if (running === release) return current;
    if (await busy(ssh, socket, saved).catch(() => true)) return { ...current, outdated: true };
    // launchd restarts the agent itself; it picks up the new release below.
    if (!mac) await stop(ssh, root, socket);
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
  // The release file records what the running process uses; the parent restarts it for updates.
  await execRemote(ssh, `set -eu
umask 077
cat > ${quote(start + '.new')} <<'GATE_START'
#!/bin/sh
umask 077
cd "$HOME" || exit 1
# launchd starts agents without SHELL; tool lookup needs the user's login shell.
if [ -z "\${SHELL:-}" ]; then
  SHELL=$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{print $2}')
  [ -n "$SHELL" ] || SHELL=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)
  export SHELL="\${SHELL:-/bin/sh}"
fi
echo $$ > ${quote(root + '/gate.pid')}
release=$(cat ${quote(root + '/release')})
runtime=${quote(runtimeBin)}
[ -x "$runtime" ] || runtime=${quote(root + '/releases/')}"$release/runtime"
exec env GATE_DATA_DIR=${quote(data)} GATE_SOCKET=${quote(socket)} GATE_ACCOUNT=1 GATE_PREVIEW_PORT=off \\
  "$runtime" --smol ${quote(root + '/releases/')}"$release/server/dist/index.js" >>${quote(root + '/gate.log')} 2>&1
GATE_START
chmod 700 ${quote(start + '.new')}
mv ${quote(start + '.new')} ${quote(start)}
printf %s ${quote(release)} > ${quote(root + '/release')}`);
  if (mac) {
    const plist = posix.join(posix.dirname(posix.dirname(root)), 'Library/LaunchAgents', accountLabel + '.plist');
    const temp = `${plist}.${randomUUID()}`;
    await execRemote(ssh, `set -eu
umask 077
mkdir -p ${quote(posix.dirname(plist))}
cat > ${quote(temp)} <<'GATE_PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${accountLabel}</string>
<key>ProgramArguments</key><array><string>${xml(start)}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>
GATE_PLIST
plutil -lint ${quote(temp)} >/dev/null && mv ${quote(temp)} ${quote(plist)}
domain="gui/$(id -u)"
if launchctl print "$domain/${accountLabel}" >/dev/null 2>&1; then launchctl kickstart -k "$domain/${accountLabel}"
else launchctl bootstrap "$domain" ${quote(plist)}; fi`);
  } else await execRemote(ssh, `setsid -f ${quote(start)} </dev/null >/dev/null 2>&1`);
  let token = '';
  let failure: Error | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    token ||= await execRemote(ssh, `cat ${quote(data + '/token')} 2>/dev/null || true`);
    if (!token) continue;
    let started: AccountGate | undefined;
    try { started = await identify(ssh, socket, token, release); } catch (error) { failure = error as Error; }
    if (started) {
      // Keep the release that was running before as a rollback point and remove older ones.
      await execRemote(ssh, `cd ${quote(root + '/releases')} && for entry in *; do
  case "$entry" in ${quote(release)}|${quote(running || release)}) ;; unpack.*) ;; *) rm -rf -- "$entry" ;; esac
done`).catch(() => {});
      return started;
    }
  }
  const log = await execRemote(ssh, `tail -n 5 ${quote(root + '/gate.log')} 2>/dev/null || true`).catch(() => '');
  throw new Error(`The account Gate did not start. ${log || failure?.message || ''}`.trim());
}

// Earlier Gates ran a separate Mac desktop child for Antigravity and Claude Code. The account Gate replaces it,
// so stop its LaunchAgent once the account's connections have moved. Its files stay in place.
export async function retireDesktopChild(ssh: Client) {
  await execRemote(ssh, `[ "$(uname -s)" = Darwin ] || exit 0
label=com.marukohe.gate.desktop.v1
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$label.plist"`);
}
