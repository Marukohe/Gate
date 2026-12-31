import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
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

const JS_RUNTIMES = new Set(['node', 'nodejs', 'bun', 'runtime', 'gate-runtime']);
const DIRECT_GATE_BINS = new Set(['gate', 'gate.cmd', 'gate.exe']);
const FLAGS_WITH_VALUE = new Set([
  '-r', '--require', '--import', '--loader', '--conditions', '-C',
  '--env-file', '--env-file-if-exists', '--preload', '--cwd',
  '--max-old-space-size', '--inspect-port', '--title', '-c',
]);
const INLINE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

function baseNameLower(token) {
  if (!token) return '';
  const norm = String(token).replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  return (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
}

function stripExe(name) {
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

function isGatePackageDir(dir) {
  if (!dir) return false;
  const standaloneFile = path.join(dir, 'standalone.json');
  if (existsSync(standaloneFile)) {
    try {
      const meta = JSON.parse(readFileSync(standaloneFile, 'utf8'));
      if (typeof meta?.asset === 'string' && meta.asset.startsWith('gate-bun-')) return true;
    } catch { /* ignore */ }
  }
  const pkgFile = path.join(dir, 'package.json');
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
      return pkg?.name === '@marukohe/gate';
    } catch { return false; }
  }
  return null; // directory not on local disk (e.g. unit test fixture path)
}

function isGateEntryScript(scriptPath) {
  if (!scriptPath) return false;
  const raw = String(scriptPath);
  const normLower = raw.replace(/\\/g, '/').toLowerCase();
  const pathMod = raw.includes('\\') ? path.win32 : path;
  if (normLower === 'bin/gate.js' || normLower.endsWith('/bin/gate.js') || normLower.endsWith('/bin/gate')) {
    const pkgDir = pathMod.dirname(pathMod.dirname(raw));
    const verified = isGatePackageDir(pkgDir);
    return verified !== false;
  }
  if (normLower === 'server/dist/index.js' || normLower.endsWith('/server/dist/index.js')) {
    const pkgDir = pathMod.dirname(pathMod.dirname(pathMod.dirname(raw)));
    const verified = isGatePackageDir(pkgDir);
    return verified !== false;
  }
  return false;
}

function findEntryScript(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === '--') return args[i + 1] || null;
    if (INLINE_CODE_FLAGS.has(arg)) return null;
    if (FLAGS_WITH_VALUE.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return null;
}

function splitQuotedArgs(line) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') {
        // Follow Windows CommandLineToArgvW / POSIX quote rules: backslashes only escape a following '"',
        // preserving literal Windows path separators like "C:\Users\...\bin\gate.js".
        let bs = 1;
        while (i + bs < line.length && line[i + bs] === '\\') bs++;
        if (i + bs < line.length && line[i + bs] === '"') {
          cur += '\\'.repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            cur += '"';
            i += bs;
          } else {
            i += bs - 1;
          }
        } else {
          cur += '\\'.repeat(bs);
          i += bs - 1;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Determine whether a process (given its argv array and optional resolved executable path)
 * is actually a Gate process — based strictly on executable + entry script, never whole-cmdline substring match.
 */
export function isGateProcessArgv(argv, exePath = '') {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const bin0 = baseNameLower(argv[0]);
  const exeBin = exePath ? baseNameLower(exePath) : '';

  // Direct Gate launcher binary (ONLY as argv[0], never as an argument like `ssh gate`).
  if (DIRECT_GATE_BINS.has(bin0)) {
    return true;
  }

  // Must be a recognized JS runtime (checking argv[0] and/or resolved /proc/<pid>/exe).
  const isRuntime = JS_RUNTIMES.has(stripExe(bin0)) || JS_RUNTIMES.has(stripExe(exeBin));
  if (!isRuntime) return false;

  const entry = findEntryScript(argv.slice(1));
  if (!entry) return false;
  return isGateEntryScript(entry);
}

/**
 * Parse a flat command line string (such as macOS `ps -o args=` or Windows CommandLine,
 * including unquoted paths with spaces) into executable + entry script and check if it is Gate.
 */
export function isGateCommandLine(cmdline, exePath = '') {
  if (!cmdline || typeof cmdline !== 'string') return false;
  const trimmed = cmdline.trim();
  if (!trimmed) return false;

  // 1) Quoted / normal tokenized argv
  const tokens = splitQuotedArgs(trimmed);
  if (isGateProcessArgv(tokens, exePath)) return true;

  // 2) Fallback for macOS `ps -o args=` or Windows CommandLine when unquoted paths contain spaces.
  const nonGateLeader = /\s-\S|\b(?:ssh|scp|tail|head|cat|less|more|vim|nvim|vi|nano|emacs|code|subl|grep|rg|awk|sed|open|stat|ls|rm|mv|cp|chmod|chown|python\d*|ruby|perl)\s/i;
  const directMatch = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|([^\s].*?[/\\]gate(?:\.cmd|\.exe)?))(?=$|\s["']?--?(?:foreground|port|host|data-dir|[phdf])\b|\s*$)/i);
  if (directMatch) {
    const exeTok = directMatch[1] || directMatch[2] || directMatch[3] || '';
    if (!nonGateLeader.test(exeTok)) {
      return isGateProcessArgv([exeTok], exePath);
    }
  }

  const runtimeMatch = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|(\S.*?(?:^|[/\\])(?:node|nodejs|bun|runtime|gate-runtime)(?:\.exe)?))(?:\s+([\s\S]+))$/i);
  if (runtimeMatch) {
    const exeTok = runtimeMatch[1] || runtimeMatch[2] || runtimeMatch[3] || '';
    const rest = (runtimeMatch[4] || '').trim();
    if (!nonGateLeader.test(exeTok)) {
      const restNoFlags = rest.replace(/^(?:["']?--?(?:smol|no-warnings|enable-source-maps|inspect(?:=[^\s"']+)?)["']?\s+)+/, '');
      const entryMatch = restNoFlags.match(/^(?:"([^"]+)"|'([^']+)'|([^\s].*?(?:[/\\](?:bin[/\\]gate(?:\.js)?|server[/\\]dist[/\\]index\.js))))(?=$|\s["']?--?(?:foreground|port|host|data-dir|[phdf])\b|\s*$)/i);
      if (entryMatch) {
        const script = entryMatch[1] || entryMatch[2] || entryMatch[3] || '';
        return isGateProcessArgv([exeTok, script], exePath);
      }
    }
  }

  return false;
}

export function readLinuxArgv(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!raw) return [];
    const parts = raw.split('\0');
    if (parts.length && parts[parts.length - 1] === '') parts.pop();
    return parts;
  } catch {
    return [];
  }
}

export function readLinuxExe(pid) {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return '';
  }
}

let cachedBootTimeSec = null;
function linuxBootTimeSec() {
  if (cachedBootTimeSec !== null) return cachedBootTimeSec;
  try {
    const stat = readFileSync('/proc/stat', 'utf8');
    const match = stat.match(/^btime\s+(\d+)/m);
    if (match) cachedBootTimeSec = Number(match[1]);
  } catch { /* ignore */ }
  return cachedBootTimeSec;
}

export function readLinuxProcessStartMs(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2 (comm) is enclosed in parentheses and may contain spaces/parens; take the last ')'.
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // After ')': index 0 is field 3 (state), so field 22 (starttime) is index 19.
    const startTicks = Number(fields[19]);
    const btime = linuxBootTimeSec();
    if (!Number.isFinite(startTicks) || btime === null) return null;
    const clkTck = 100; // USER_HZ on Linux x86_64/arm64
    return (btime + startTicks / clkTck) * 1000;
  } catch {
    return null;
  }
}

export async function readProcessStartMs(pid, { platform = process.platform, env = process.env, readStartTimeMs } = {}) {
  if (readStartTimeMs) return readStartTimeMs(pid);
  if (platform === 'linux') return readLinuxProcessStartMs(pid);
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('ps', ['-p', String(pid), '-o', 'lstart='], { env, timeout: 3_000 });
      const parsed = Date.parse(stdout.trim());
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    try {
      const { stdout } = await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`,
      ], { env, timeout: 3_000 });
      const parsed = Date.parse(stdout.trim());
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function processLooksLikeGate(pid, { platform = process.platform, env = process.env, readArgv, readCmdline } = {}) {
  if (readArgv) {
    return isGateProcessArgv(await readArgv(pid));
  }
  if (readCmdline) {
    return isGateCommandLine(await readCmdline(pid));
  }
  if (platform === 'linux') {
    return isGateProcessArgv(readLinuxArgv(pid), readLinuxExe(pid));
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
 * actually holds `<dataDir>/gate.db` open, using the exact same executable/entry check.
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
          if (isGateProcessArgv(readLinuxArgv(pid), readLinuxExe(pid))) return pid;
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
  const readArgv = options.readArgv;
  const readCmdline = options.readCmdline;
  const readStartTimeMs = options.readStartTimeMs;
  const findHolder = options.findHolder ?? ((dir) => findGateDataDirHolder(dir, { platform, selfPid }));
  const targetDir = canonicalPath(dataDir);
  const recordFile = runningRecordPath(dataDir);

  let raw = null;
  let recordWrittenMs = 0;
  try {
    raw = JSON.parse(readFileSync(recordFile, 'utf8'));
    const st = statSync(recordFile);
    recordWrittenMs = Math.max(Number(raw?.startedAt) || 0, st.mtimeMs || 0);
  } catch { /* no record */ }

  const validRecord = raw
    && Number.isInteger(raw.pid) && raw.pid > 0
    && typeof raw.url === 'string' && /^http:\/\/(127\.0\.0\.1|\[[0-9a-fA-F:]+\]|[\w.-]+):\d+$/.test(raw.url)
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
          const urlHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
            ? parsed.hostname.slice(1, -1)
            : parsed.hostname;
          // Legacy records omitted `host` and mapped 0.0.0.0 -> 127.0.0.1 (:: -> ::1) in `url`.
          // Preserve explicit non-default addresses (e.g. 127.0.0.2 or a LAN IP) from the verified URL,
          // while treating 127.0.0.1 / ::1 / localhost in legacy records as unknown host.
          const inferredHost = (urlHost && urlHost !== '127.0.0.1' && urlHost !== '::1' && urlHost !== 'localhost')
            ? urlHost
            : null;
          return {
            state: 'running',
            info: {
              pid,
              url,
              host: typeof raw.host === 'string' && raw.host ? raw.host : inferredHost,
              port: Number.isInteger(raw.port) ? raw.port : Number(parsed.port),
              key,
              service: raw.service && typeof raw.service === 'object' ? raw.service : null,
            },
          };
        }
        // A different server or copied dataDir responded on that port -> record is stale.
      } else if (timedOut) {
        // Distinguish a truly paused/unresponsive Gate from a stale record whose PID & port were reused.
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
        } else {
          // On platforms without /proc fd inspection, verify BOTH process identity AND start time.
          // If the process started after the running record was written, its PID was reused.
          const procStartMs = await readProcessStartMs(pid, { platform, env, readStartTimeMs });
          const pidReused = procStartMs !== null && recordWrittenMs > 0 && procStartMs > recordWrittenMs + 2_000;
          if (!pidReused && await processLooksLikeGate(pid, { platform, env, readArgv, readCmdline })) {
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

function pathWithinRoot(candidate, rootDir, caseInsensitive = false) {
  if (!candidate || !rootDir) return false;
  const c = caseInsensitive ? canonicalPath(candidate).toLowerCase() : canonicalPath(candidate);
  const r = caseInsensitive ? canonicalPath(rootDir).toLowerCase() : canonicalPath(rootDir);
  if (c === r) return true;
  const sep = r.endsWith(path.sep) ? '' : path.sep;
  if (c.startsWith(r + sep)) return true;
  // Also handle Windows backslashes when running unit tests on POSIX
  const cNorm = (caseInsensitive ? String(candidate).toLowerCase() : String(candidate)).replace(/\\/g, '/').replace(/\/+$/, '');
  const rNorm = (caseInsensitive ? String(rootDir).toLowerCase() : String(rootDir)).replace(/\\/g, '/').replace(/\/+$/, '');
  return cNorm === rNorm || cNorm.startsWith(rNorm + '/');
}

function isShortLivedGateCommand(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return true;
  const subcommands = new Set(['stop', 'status', 'autostart', 'update', 'uninstall']);
  const flagsWithVal = new Set(['-p', '--port', '-h', '--host', '-d', '--data-dir']);
  const bin0 = baseNameLower(argv[0]);
  let start = 1;
  if (!DIRECT_GATE_BINS.has(bin0)) {
    const entry = findEntryScript(argv.slice(1));
    if (!entry) return true;
    const norm = String(entry).replace(/\\/g, '/').toLowerCase();
    if (norm === 'server/dist/index.js' || norm.endsWith('/server/dist/index.js')) return false;
    const idx = argv.indexOf(entry, 1);
    start = idx >= 0 ? idx + 1 : argv.length;
  }
  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '--version' || a === '-v') return true;
    if (flagsWithVal.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return subcommands.has(a);
  }
  return false;
}

function extractDataDirFromArgv(argv) {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '-d' || a === '--data-dir') && argv[i + 1]) return argv[i + 1];
    if (a.startsWith('--data-dir=')) return a.slice('--data-dir='.length);
  }
  return null;
}

function readLinuxEnvironMap(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, 'utf8');
    const map = {};
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) map[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return map;
  } catch {
    return null;
  }
}

function readLinuxAncestorPids(startPid = process.pid) {
  const set = new Set([startPid]);
  let cur = startPid;
  for (let depth = 0; depth < 12; depth++) {
    try {
      const stat = readFileSync(`/proc/${cur}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      if (rp < 0) break;
      const fields = stat.slice(rp + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid) || ppid <= 1 || set.has(ppid)) break;
      set.add(ppid);
      cur = ppid;
    } catch {
      break;
    }
  }
  return set;
}

function findLinuxProcessGateDbDir(pid) {
  let fds;
  try { fds = readdirSync(`/proc/${pid}/fd`); } catch { return null; }
  for (const fd of fds) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.endsWith('/gate.db')) return path.dirname(target);
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Find live Gate server processes belonging strictly to this installation (`ownedRoot`),
 * excluding current process/ancestors, short-lived CLI commands, and account Gates.
 * Returns `{ ok: boolean, processes: Array<{ pid: number, dataDir: string | null }> }`.
 */
export async function findOwnedGateProcesses({
  ownedRoot,
  platform = process.platform,
  env = process.env,
  selfPid = process.pid,
} = {}) {
  if (!ownedRoot) return { ok: false, processes: [] };

  if (platform === 'linux') {
    let entries;
    try { entries = readdirSync('/proc'); } catch { return { ok: false, processes: [] }; }
    const skipPids = readLinuxAncestorPids(selfPid);
    const processes = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (skipPids.has(pid)) continue;
      const argv = readLinuxArgv(pid);
      if (argv.length === 0) continue;
      const exe = readLinuxExe(pid);
      if (!isGateProcessArgv(argv, exe)) continue;
      if (isShortLivedGateCommand(argv)) continue;

      const entryScript = findEntryScript(argv.slice(1));
      const owned = pathWithinRoot(exe, ownedRoot)
        || pathWithinRoot(argv[0], ownedRoot)
        || pathWithinRoot(entryScript, ownedRoot);
      if (!owned) continue;

      const procEnv = readLinuxEnvironMap(pid);
      if (procEnv && (procEnv.GATE_ACCOUNT === '1' || Boolean(procEnv.GATE_SOCKET))) continue;

      let dataDir = procEnv?.GATE_DATA_DIR || extractDataDirFromArgv(argv) || null;
      if (dataDir && !path.isAbsolute(dataDir)) {
        try { dataDir = path.resolve(readlinkSync(`/proc/${pid}/cwd`), dataDir); } catch { dataDir = null; }
      }
      if (!dataDir) dataDir = findLinuxProcessGateDbDir(pid);
      if (!dataDir && procEnv?.HOME) dataDir = path.join(procEnv.HOME, '.gate');

      processes.push({ pid, dataDir: dataDir ? path.resolve(dataDir) : null });
    }
    return { ok: true, processes };
  }

  if (platform === 'darwin') {
    try {
      const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
      const psArgs = uid ? ['-ww', '-u', uid, '-o', 'pid=,ppid=,args='] : ['-ww', '-o', 'pid=,ppid=,args='];
      const { stdout } = await run('ps', psArgs, { env, timeout: 2_000, maxBuffer: 4 * 1024 * 1024 });
      const rows = [];
      const ppidMap = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        ppidMap.set(pid, ppid);
        rows.push({ pid, cmdline: m[3].trim() });
      }
      const skipPids = new Set([selfPid]);
      let cur = selfPid;
      for (let depth = 0; depth < 12; depth++) {
        const parent = ppidMap.get(cur);
        if (!parent || parent <= 1 || skipPids.has(parent)) break;
        skipPids.add(parent);
        cur = parent;
      }
      const processes = [];
      for (const row of rows) {
        if (skipPids.has(row.pid)) continue;
        if (!isGateCommandLine(row.cmdline)) continue;
        const tokens = splitQuotedArgs(row.cmdline);
        if (isShortLivedGateCommand(tokens)) continue;
        const entryScript = findEntryScript(tokens.slice(1));
        const owned = pathWithinRoot(tokens[0], ownedRoot)
          || pathWithinRoot(entryScript, ownedRoot)
          || row.cmdline.includes(ownedRoot);
        if (!owned) continue;
        if (/\bGATE_ACCOUNT=1\b|\bGATE_SOCKET=/.test(row.cmdline)) continue;
        const argDir = extractDataDirFromArgv(tokens);
        processes.push({ pid: row.pid, dataDir: argDir && path.isAbsolute(argDir) ? path.resolve(argDir) : null });
      }
      return { ok: true, processes };
    } catch {
      return { ok: false, processes: [] };
    }
  }

  if (platform === 'win32') {
    try {
      const { stdout } = await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)\" }",
      ], { env, timeout: 4_000, maxBuffer: 4 * 1024 * 1024 });
      const rows = [];
      const ppidMap = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const cmdline = parts.slice(2).join('\t').trim();
        if (!Number.isInteger(pid) || !cmdline) continue;
        ppidMap.set(pid, ppid);
        rows.push({ pid, cmdline });
      }
      const skipPids = new Set([selfPid]);
      let cur = selfPid;
      for (let depth = 0; depth < 12; depth++) {
        const parent = ppidMap.get(cur);
        if (!parent || parent <= 0 || skipPids.has(parent)) break;
        skipPids.add(parent);
        cur = parent;
      }
      const processes = [];
      for (const row of rows) {
        if (skipPids.has(row.pid)) continue;
        if (!isGateCommandLine(row.cmdline)) continue;
        const tokens = splitQuotedArgs(row.cmdline);
        if (isShortLivedGateCommand(tokens)) continue;
        const entryScript = findEntryScript(tokens.slice(1));
        const owned = pathWithinRoot(tokens[0], ownedRoot, true)
          || pathWithinRoot(entryScript, ownedRoot, true);
        if (!owned) continue;
        const argDir = extractDataDirFromArgv(tokens);
        processes.push({ pid: row.pid, dataDir: argDir ? path.resolve(argDir) : null });
      }
      return { ok: true, processes };
    } catch {
      return { ok: false, processes: [] };
    }
  }

  return { ok: false, processes: [] };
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
