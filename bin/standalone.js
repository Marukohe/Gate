import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const manifest = fileURLToPath(new URL('../standalone.json', import.meta.url));
export const standaloneManifestPath = manifest;
export const standalone = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8'));
export const installRoot = path.resolve(path.dirname(manifest), '../..');
export const binary = process.platform === 'win32' ? 'runtime.exe' : 'runtime';

const PROXY_ENV_NAMES = [
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
];
const FETCH_STALL_MS = 30_000;

export function hasProxyEnv(env = process.env) {
  return Boolean(env && PROXY_ENV_NAMES.some(name => name.toLowerCase() !== 'no_proxy' && Boolean(env[name])));
}

function parseProxyEnv(output) {
  const result = {};
  for (const record of output.split('\0')) {
    if (!record.startsWith('gate-proxy-')) continue;
    const body = record.slice('gate-proxy-'.length);
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const name = body.slice(0, eq);
    const value = body.slice(eq + 1);
    if (PROXY_ENV_NAMES.includes(name) && value && !/[\r\n\0]/.test(value)) {
      result[name] = value;
    }
  }
  return result;
}

// Services started by launchd/systemd rarely inherit proxy exports from ~/.zshrc or ~/.bashrc.
// Probe the user's shell once per update attempt when process.env has no proxy configured.
export async function resolveProxyEnv(env = process.env) {
  if (hasProxyEnv(env) || process.platform === 'win32') return {};
  const userShell = env.SHELL || '/bin/sh';
  const script = PROXY_ENV_NAMES
    .map(name => `[ -n "\${${name}:-}" ] && printf '\\0gate-proxy-${name}=%s\\0' "\${${name}}"`)
    .join('\n') + '\ntrue';
  const attempts = userShell.endsWith('/sh') ? [['-lc', script]] : [['-ilc', script], ['-ic', script], ['-lc', script]];
  for (const args of attempts) {
    try {
      const { stdout } = await run(userShell, args, { env, timeout: 3_000, maxBuffer: 64 * 1024 });
      const found = parseProxyEnv(stdout);
      if (Object.keys(found).length) return found;
    } catch { /* Try the next shell mode or continue without shell proxy env. */ }
  }
  return {};
}

function redactUrls(message) {
  return String(message ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
}

function abortReason(signal, fallback) {
  if (signal?.aborted) {
    if (signal.reason instanceof Error) return signal.reason;
    if (typeof signal.reason === 'string' && signal.reason) return new Error(signal.reason);
  }
  return fallback;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function fetchToFile(url, destination, signal) {
  const attempt = new AbortController();
  let stalled = false;
  let stallTimer;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      attempt.abort(new Error('Download stalled without receiving data.'));
    }, FETCH_STALL_MS);
  };
  const onOuterAbort = () => attempt.abort(signal?.reason);
  if (signal?.aborted) throw abortReason(signal, new Error('Download aborted.'));
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  resetStall();
  try {
    const res = await fetch(url, { signal: attempt.signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error('Release download returned HTTP ' + res.status), { status: res.status });
    }
    const reader = res.body.getReader();
    const body = Readable.from((async function* () {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStall();
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    })());
    await pipeline(body, createWriteStream(destination, { flags: 'w', mode: 0o600 }), { signal: attempt.signal });
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal, error);
    if (stalled) throw new Error('Download stalled without receiving data.');
    throw error;
  } finally {
    clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

async function curlToFile(url, destination, env, signal) {
  const args = [
    '--fail', '--silent', '--show-error', '--location',
    '--retry', '2', '--retry-delay', '2',
    '--connect-timeout', '20',
    '--speed-time', '30', '--speed-limit', '1024',
    '--output', destination, url,
  ];
  try {
    await run('curl', args, { env, signal });
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal, error);
    const detail = redactUrls((error.stderr || error.message || '').trim().split('\n').at(-1));
    throw Object.assign(new Error(detail || 'curl download failed.'), { code: error.code });
  }
}

export async function downloadFile(url, destination, signal, options = {}) {
  const baseEnv = options.env ?? process.env;
  const proxyEnv = options.proxyEnv ?? await resolveProxyEnv(baseEnv);
  const env = Object.keys(proxyEnv).length ? { ...baseEnv, ...proxyEnv } : baseEnv;
  if (hasProxyEnv(env)) {
    try {
      await curlToFile(url, destination, env, signal);
      return;
    } catch (error) {
      if (signal?.aborted || error.code !== 'ENOENT') throw error;
    }
  }
  try {
    await fetchToFile(url, destination, signal);
  } catch (error) {
    if (signal?.aborted || error.status) throw error;
    try {
      await curlToFile(url, destination, env, signal);
    } catch (curlError) {
      if (signal?.aborted) throw abortReason(signal, curlError);
      throw new Error(`${redactUrls(error.message)}; curl: ${curlError.message}`);
    }
  }
}

export async function downloadText(url, timeoutMs = 15_000, options = {}) {
  const baseEnv = options.env ?? process.env;
  const proxyEnv = options.proxyEnv ?? await resolveProxyEnv(baseEnv);
  const env = Object.keys(proxyEnv).length ? { ...baseEnv, ...proxyEnv } : baseEnv;
  const curlFetch = async () => {
    const marker = '\nGATE_HTTP_STATUS:';
    const { stdout } = await run('curl', [
      '--silent', '--show-error', '--location',
      '--max-time', String(Math.ceil(timeoutMs / 1000)),
      '--write-out', `${marker}%{http_code}`,
      url,
    ], { env, maxBuffer: 1024 * 1024 });
    const split = stdout.lastIndexOf(marker);
    if (split === -1) throw new Error('Unexpected response from curl.');
    const body = stdout.slice(0, split);
    const status = Number(stdout.slice(split + marker.length).trim());
    return { status, body };
  };
  if (hasProxyEnv(env)) {
    try {
      return await curlFetch();
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(redactUrls((error.stderr || error.message || '').trim().split('\n').at(-1)));
    }
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text() };
  } catch (error) {
    try {
      return await curlFetch();
    } catch (curlError) {
      const detail = redactUrls((curlError.stderr || curlError.message || '').trim().split('\n').at(-1));
      throw new Error(`${redactUrls(error.message)}; curl: ${detail}`);
    }
  }
}

export function activeDirectory() {
  const name = readFileSync(path.join(installRoot, 'current'), 'utf8').trim();
  if (!/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/.test(name)) throw new Error('Invalid active Gate version.');
  return path.join(installRoot, 'versions', name);
}
export function stableRuntimePath(directory, root = installRoot) {
  if (process.platform === 'win32') return path.join(directory, binary);
  const stable = path.join(root, 'bin', 'gate-runtime');
  return existsSync(stable) ? stable : path.join(directory, binary);
}
// Keep a stable executable path across Gate updates so macOS TCC permissions stay bound to one entry.
// Only replace gate-runtime when the bundled Bun binary actually changes.
export async function syncStableRuntime(directory, root = installRoot) {
  const source = path.join(directory, binary);
  if (process.platform === 'win32') return source;
  const targetDir = path.join(root, 'bin');
  const target = path.join(targetDir, 'gate-runtime');
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const sourceHash = await sha256File(source);
  const targetHash = existsSync(target) ? await sha256File(target).catch(() => '') : '';
  if (sourceHash !== targetHash) {
    const temp = `${target}.${randomUUID()}`;
    try {
      await copyFile(source, temp);
      await chmod(temp, 0o755);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
  return target;
}
export async function selectDirectory(directory) {
  await syncStableRuntime(directory);
  const pointer = path.join(installRoot, 'current.' + randomUUID());
  await writeFile(pointer, path.basename(directory), { mode: 0o600 });
  await rename(pointer, path.join(installRoot, 'current'));
}
export async function releaseInfo() {
  const base = process.env.GATE_RELEASE_BASE || 'https://github.com/Marukohe/Gate/releases/latest/download';
  const { status, body } = await downloadText(base + '/' + standalone.asset + '.json', 15_000);
  if (status === 404) throw new Error('The latest release has no standalone build for ' + standalone.asset + ' yet.');
  if (status < 200 || status >= 300) throw new Error('Release lookup returned HTTP ' + status);
  const { version, sha256 } = JSON.parse(body);
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid release metadata.');
  const pinned = base === 'https://github.com/Marukohe/Gate/releases/latest/download'
    ? base.replace('latest/download', 'download/v' + version) : base;
  return { version, sha256, asset: pinned + '/' + standalone.asset + '.tar.gz' };
}
export async function unpackRelease(release, signal) {
  const previous = activeDirectory();
  const installed = await mkdtemp(path.join(installRoot, 'versions', 'build.'));
  const archive = path.join(installed, 'archive');
  try {
    await downloadFile(release.asset, archive, signal);
    if (await sha256File(archive) !== release.sha256) throw new Error('Release checksum mismatch.');
    await run('tar', ['-xzf', archive, '-C', installed], { signal });
    await rm(archive);
    const meta = JSON.parse(await readFile(path.join(installed, 'standalone.json'), 'utf8'));
    const { stdout } = await run(path.join(installed, binary), [path.join(installed, 'bin/gate.js'), '--version'], { signal });
    if (meta.asset !== standalone.asset || stdout.trim() !== release.version) throw new Error('Release verification failed.');
    return { installed, root: installed, previous, version: release.version };
  } catch (error) {
    await rm(installed, { recursive: true, force: true });
    throw abortReason(signal, error);
  }
}

function canonicalPath(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

export function isGateCommandLine(cmdline) {
  if (!cmdline) return false;
  return /(?:^|[\s/\\"'(\0])(?:gate-runtime(?:\.exe)?|gate(?:\.js|\.cmd)?|server[/\\]dist[/\\]index\.js|bin[/\\]gate\.js)(?:$|[\s"')\0])/i.test(cmdline);
}

export function readLinuxCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

export async function processLooksLikeGate(pid, { platform = process.platform, env = process.env, readCmdline } = {}) {
  if (readCmdline) {
    return isGateCommandLine(await readCmdline(pid));
  }
  if (platform === 'linux') {
    return isGateCommandLine(readLinuxCmdline(pid));
  }
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('ps', ['-p', String(pid), '-o', 'args='], { env, timeout: 3_000 });
      return isGateCommandLine(stdout.trim());
    } catch {
      return false;
    }
  }
  if (platform === 'win32') {
    try {
      const { stdout } = await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
      ], { env, timeout: 3_000 });
      return isGateCommandLine(stdout.trim());
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * On Linux, check whether another live Gate process owned by the current user
 * actually holds `<dataDir>/gate.db` open.
 */
export function findGateDataDirHolder(dataDir, { platform = process.platform, selfPid = process.pid } = {}) {
  if (platform !== 'linux') return null;
  const targetDb = canonicalPath(path.join(path.resolve(dataDir), 'gate.db'));
  if (!existsSync(targetDb)) return null;
  let procs;
  try { procs = readdirSync('/proc'); } catch { return null; }
  for (const entry of procs) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === selfPid) continue;
    let fds;
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        if (readlinkSync(`/proc/${entry}/fd/${fd}`) === targetDb) {
          if (isGateCommandLine(readLinuxCmdline(pid))) return pid;
          break;
        }
      } catch { /* fd closed or unreadable */ }
    }
  }
  return null;
}

export function runningRecordPath(dataDir) {
  return path.join(path.resolve(dataDir), 'standalone-running.json');
}

export async function probeRunningState(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const selfPid = options.selfPid ?? process.pid;
  const killCheck = options.killCheck ?? ((pid) => process.kill(pid, 0));
  const fetchFn = options.fetchFn ?? fetch;
  const readCmdline = options.readCmdline;
  const findHolder = options.findHolder ?? ((dir) => findGateDataDirHolder(dir, { platform, selfPid }));
  const targetDir = canonicalPath(dataDir);

  let raw = null;
  try {
    raw = JSON.parse(readFileSync(runningRecordPath(dataDir), 'utf8'));
  } catch { /* no record */ }

  const validRecord = raw
    && Number.isInteger(raw.pid) && raw.pid > 0
    && typeof raw.url === 'string' && /^http:\/\/(127\.0\.0\.1|\[::1\]|[\w.-]+):\d+$/.test(raw.url)
    && typeof raw.key === 'string' && /^[a-f0-9]{64}$/.test(raw.key)
    && !(typeof raw.dataDir === 'string' && raw.dataDir && canonicalPath(raw.dataDir) !== targetDir);

  if (validRecord) {
    const { pid, url, key } = raw;
    let pidAlive = false;
    try {
      killCheck(pid);
      pidAlive = true;
    } catch {
      // Both ESRCH (dead) and EPERM (PID recycled by another user's process) mean this record is stale.
      pidAlive = false;
    }

    if (pidAlive) {
      const challenge = randomUUID();
      let response = null;
      let timedOut = false;
      try {
        response = await fetchFn(url + '/api/auth', {
          headers: { 'X-Gate-Challenge': challenge }, redirect: 'error', signal: AbortSignal.timeout(1500),
        });
      } catch (error) {
        const code = error?.cause?.code || error?.code;
        if (code !== 'ECONNREFUSED') timedOut = true;
      }

      if (response) {
        const proof = createHmac('sha256', key).update(challenge).digest('hex');
        const proofOk = response.headers.get('X-Gate-Proof') === proof;
        const dataProofHeader = response.headers.get('X-Gate-Data-Proof');
        const dataProofOk = !dataProofHeader
          || dataProofHeader === createHmac('sha256', key).update(`datadir:${challenge}:${targetDir}`).digest('hex');

        if (proofOk && dataProofOk) {
          const parsed = new URL(url);
          return {
            state: 'running',
            info: {
              pid,
              url,
              // Legacy records omitted `host` and wrote 127.0.0.1 in `url` even when bound to 0.0.0.0.
              host: typeof raw.host === 'string' && raw.host ? raw.host : null,
              port: Number.isInteger(raw.port) ? raw.port : Number(parsed.port),
              key,
              service: raw.service && typeof raw.service === 'object' ? raw.service : null,
            },
          };
        }
        // A different server or copied dataDir responded on that port -> record is stale.
      } else if (timedOut) {
        // Distinguish a truly paused/unresponsive Gate from a stale record whose PID & port were reused!
        if (platform === 'linux') {
          const holderPid = findHolder(dataDir);
          if (holderPid !== null) {
            return {
              state: 'unresponsive',
              pid: holderPid,
              url,
              service: raw.service && typeof raw.service === 'object' ? raw.service : null,
            };
          }
          // On Linux, no live Gate process holds gate.db -> stale record.
        } else if (await processLooksLikeGate(pid, { platform, env, readCmdline })) {
          // On platforms without /proc fd inspection, only treat as unresponsive if the recorded PID actually looks like Gate.
          return {
            state: 'unresponsive',
            pid,
            url,
            service: raw.service && typeof raw.service === 'object' ? raw.service : null,
          };
        }
      }
    }
  }

  // Fallback on Linux: check whether a live Gate process still holds gate.db even without a valid responsive record
  // (e.g. an older direct `server/dist/index.js`, or a paused Gate after record deletion).
  const holderPid = findHolder(dataDir);
  if (holderPid !== null) {
    return { state: 'holder', pid: holderPid };
  }

  return { state: 'stopped' };
}

export async function inspectRunning(dataDir, options = {}) {
  const probed = await probeRunningState(dataDir, options);
  return probed.state === 'running' ? probed.info : null;
}

export async function runningInstance(dataDir, options = {}) {
  const info = await inspectRunning(dataDir, options);
  return info?.url;
}

export async function updateRunning(url, token) {
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const endpoint = url + '/api/update';
  async function request(action) {
    const res = await fetch(endpoint, {
      method: action ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(5000),
      body: action ? JSON.stringify({ action }) : undefined,
    });
    if (!res.ok) throw new Error('Gate update request returned HTTP ' + res.status);
    return res.json();
  }
  await request('check');
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const status = await request();
    if (status.phase === 'failed') throw new Error(status.error);
    if (status.phase === 'idle' && status.latestVersion) {
      if (status.latestVersion.localeCompare(status.version, 'en', { numeric: true }) <= 0) console.log('Gate is up to date.');
      else { await request('install'); console.log('Update requested. Gate will restart once idle.'); }
      return;
    }
  }
  throw new Error('Timed out checking for updates.');
}
