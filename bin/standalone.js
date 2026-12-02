import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const manifest = fileURLToPath(new URL('../standalone.json', import.meta.url));
export const standalone = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8'));
export const installRoot = path.resolve(path.dirname(manifest), '../..');
export const binary = process.platform === 'win32' ? 'runtime.exe' : 'runtime';
export function activeDirectory() {
  const name = readFileSync(path.join(installRoot, 'current'), 'utf8').trim();
  if (!/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/.test(name)) throw new Error('Invalid active Gate version.');
  return path.join(installRoot, 'versions', name);
}
export async function selectDirectory(directory) {
  const pointer = path.join(installRoot, 'current.' + randomUUID());
  await writeFile(pointer, path.basename(directory), { mode: 0o600 });
  await rename(pointer, path.join(installRoot, 'current'));
}
export async function releaseInfo() {
  const base = process.env.GATE_RELEASE_BASE || 'https://github.com/Marukohe/Gate/releases/latest/download';
  const res = await fetch(base + '/' + standalone.asset + '.json', { signal: AbortSignal.timeout(15000) });
  if (res.status === 404) throw new Error('The latest release has no standalone build for ' + standalone.asset + ' yet.');
  if (!res.ok) throw new Error('Release lookup returned HTTP ' + res.status);
  const { version, sha256 } = await res.json();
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
    const res = await fetch(release.asset, { signal });
    if (!res.ok || !res.body) throw new Error('Release download returned HTTP ' + res.status);
    const body = Readable.fromWeb(res.body);
    const hash = createHash('sha256');
    body.on('data', bytes => hash.update(bytes));
    await pipeline(body, createWriteStream(archive, { flags: 'wx' }), { signal });
    if (hash.digest('hex') !== release.sha256) throw new Error('Release checksum mismatch.');
    await run('tar', ['-xzf', archive, '-C', installed], { signal });
    await rm(archive);
    const meta = JSON.parse(await readFile(path.join(installed, 'standalone.json'), 'utf8'));
    const { stdout } = await run(path.join(installed, binary), [path.join(installed, 'bin/gate.js'), '--version'], { signal });
    if (meta.asset !== standalone.asset || stdout.trim() !== release.version) throw new Error('Release verification failed.');
    return { installed, root: installed, previous, version: release.version };
  } catch (error) {
    await rm(installed, { recursive: true, force: true });
    throw error;
  }
}

export async function runningInstance(dataDir) {
  try {
    const { pid, url, key } = JSON.parse(readFileSync(path.join(dataDir, 'standalone-running.json'), 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0 || !/^http:\/\/(127\.0\.0\.1|\[::1\]|[\w.-]+):\d+$/.test(url)) return;
    process.kill(pid, 0);
    if (!/^[a-f0-9]{64}$/.test(key)) return;
    const challenge = randomUUID();
    const response = await fetch(url + '/api/auth', {
      headers: { 'X-Gate-Challenge': challenge }, redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    const proof = createHmac('sha256', key).update(challenge).digest('hex');
    if (response.headers.get('X-Gate-Proof') === proof) return url;
  } catch { /* A clean shutdown or a stale PID leaves no running Gate. */ }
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
