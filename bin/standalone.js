import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readFileSync, realpathSync } from 'node:fs';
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

export function runningRecordPath(dataDir) {
  return path.join(path.resolve(dataDir), 'standalone-running.json');
}

export async function probeRunningState(dataDir) {
  const targetDir = canonicalPath(dataDir);
  let raw;
  try {
    raw = JSON.parse(readFileSync(runningRecordPath(dataDir), 'utf8'));
  } catch {
    return { state: 'stopped' };
  }
  const { pid, url, key } = raw;
  if (!Number.isInteger(pid) || pid <= 0 || !/^http:\/\/(127\.0\.0\.1|\[::1\]|[\w.-]+):\d+$/.test(url) || !/^[a-f0-9]{64}$/.test(key)) {
    return { state: 'stopped' };
  }
  // If the record explicitly names another data directory (e.g. copied dataDir), it is not this directory's instance.
  if (typeof raw.dataDir === 'string' && raw.dataDir && canonicalPath(raw.dataDir) !== targetDir) {
    return { state: 'stopped' };
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return { state: 'stopped' };
    return { state: 'unresponsive', pid, url, service: raw.service && typeof raw.service === 'object' ? raw.service : null, reason: error.message };
  }

  const challenge = randomUUID();
  let response;
  try {
    response = await fetch(url + '/api/auth', {
      headers: { 'X-Gate-Challenge': challenge }, redirect: 'error', signal: AbortSignal.timeout(1500),
    });
  } catch (error) {
    const code = error?.cause?.code || error?.code;
    // Nothing is listening on that port (e.g. stale record whose PID was recycled by an unrelated process).
    if (code === 'ECONNREFUSED') {
      return { state: 'stopped' };
    }
    // PID is still alive, record matches this dataDir, and HTTP probe timed out / hung.
    // Distinguish this from cleanly stopped so stop/uninstall never deletes files while Gate is paused.
    return {
      state: 'unresponsive',
      pid,
      url,
      service: raw.service && typeof raw.service === 'object' ? raw.service : null,
      reason: error?.message || 'HTTP verification timed out',
    };
  }

  const proof = createHmac('sha256', key).update(challenge).digest('hex');
  if (response.headers.get('X-Gate-Proof') !== proof) {
    return { state: 'stopped' };
  }

  const dataProofHeader = response.headers.get('X-Gate-Data-Proof');
  if (dataProofHeader) {
    const expectedDataProof = createHmac('sha256', key).update(`datadir:${challenge}:${targetDir}`).digest('hex');
    if (dataProofHeader !== expectedDataProof) {
      return { state: 'stopped' };
    }
  }

  const parsed = new URL(url);
  return {
    state: 'running',
    info: {
      pid,
      url,
      // Legacy records omitted `host` and wrote 127.0.0.1 in `url` even when bound to 0.0.0.0.
      // Keep unknown bind host as null instead of misreporting it as 127.0.0.1.
      host: typeof raw.host === 'string' && raw.host ? raw.host : null,
      port: Number.isInteger(raw.port) ? raw.port : Number(parsed.port),
      key,
      service: raw.service && typeof raw.service === 'object' ? raw.service : null,
    },
  };
}

export async function inspectRunning(dataDir) {
  const probed = await probeRunningState(dataDir);
  return probed.state === 'running' ? probed.info : null;
}

export async function runningInstance(dataDir) {
  const info = await inspectRunning(dataDir);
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
