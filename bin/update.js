import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { standalone, installRoot, releaseInfo, runningInstance, updateRunning, unpackRelease, selectDirectory, hasProxyEnv, resolveProxyEnv } from './standalone.js';
import { formatUpdated } from './messages.js';
import { inspectUpdateRestartState } from './lifecycle.js';
import { devNull, homedir } from 'node:os';

const run = promisify(execFile);

const releases = 'https://github.com/Marukohe/Gate/releases';
export const packageDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const windows = process.platform === 'win32';

export function installedVersion() {
  return JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
}

export function installPrefix() {
  if (standalone) return installRoot;
  const modulesDir = path.resolve(packageDir, '../..');
  const prefix = path.resolve(modulesDir, windows ? '..' : '../..');
  const globalModules = windows ? 'node_modules' : path.join('lib', 'node_modules');
  const launcher = windows ? path.join(prefix, 'gate.cmd') : path.join(prefix, 'bin', 'gate');
  const cli = path.join(packageDir, 'bin', 'gate.js');

  // Use the running installation's prefix even if npm currently defaults to another one.
  if (packageDir !== path.join(prefix, globalModules, '@marukohe', 'gate') || !existsSync(launcher) ||
    (!windows && realpathSync(launcher) !== cli)) {
    throw new Error('Install Gate globally with npm to use gate update.');
  }
  return prefix;
}

export async function latestRelease() {
  if (standalone) return releaseInfo();
  const latestAsset = `${releases}/latest/download/gate.tgz`;
  const proxyEnv = await resolveProxyEnv();
  const env = Object.keys(proxyEnv).length ? { ...process.env, ...proxyEnv } : process.env;
  let status;
  let location = '';
  const curlHead = async () => {
    const { stdout } = await run('curl', [
      '--head', '--silent', '--show-error', '--max-time', '15',
      '--output', devNull, '--write-out', '%{http_code}\n%{redirect_url}',
      latestAsset,
    ], { env });
    const [codeLine = '', loc = ''] = stdout.split(/\r?\n/);
    return { status: Number(codeLine.trim()), location: loc.trim() };
  };
  if (hasProxyEnv(env)) {
    try {
      ({ status, location } = await curlHead());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!status) {
    try {
      // GitHub points the public download at a versioned URL without a REST API request.
      const response = await fetch(latestAsset, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      status = response.status;
      location = response.headers.get('location') ?? '';
    } catch (error) {
      ({ status, location } = await curlHead().catch(() => { throw error; }));
    }
  }
  if (status < 300 || status >= 400) {
    throw new Error(`GitHub release check returned HTTP ${status}.`);
  }
  const asset = new URL(location, latestAsset).href;
  const downloads = `${releases}/download/`;
  const latest = asset.startsWith(downloads) && /^v(\d+\.\d+\.\d+)\/gate\.tgz$/.exec(asset.slice(downloads.length))?.[1];
  if (!latest) throw new Error('GitHub returned an unexpected release URL.');
  return { version: latest, asset };
}

export async function installRelease(prefix, { asset }, signal) {
  const args = ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', asset];
  const nodeDir = path.dirname(process.execPath);
  const proxyEnv = await resolveProxyEnv();
  // On Windows, invoke npm's JS entry point directly to avoid passing paths through cmd.exe.
  const command = windows ? process.execPath : 'npm';
  if (windows) args.unshift(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit', signal,
      env: { ...process.env, ...proxyEnv, PATH: [nodeDir, process.env.PATH].filter(Boolean).join(path.delimiter) },
    });
    let failure;
    child.once('error', (error) => { failure = error; });
    child.once('close', (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(`npm install exited with ${signal ?? code}.`));
    });
  });
}

export function compareVersions(a, b) {
  return a.localeCompare(b, 'en', { numeric: true });
}

export async function update() {
  const prefix = installPrefix();
  if (standalone) {
    const data = process.env.GATE_DATA_DIR || path.join(homedir(), '.gate');
    const url = await runningInstance(data);
    if (url) return updateRunning(url, process.env.GATE_TOKEN || readFileSync(path.join(data, 'token'), 'utf8').trim());
  }
  const current = installedVersion();
  const release = await latestRelease();
  const latest = release.version;
  const comparison = compareVersions(current, latest);
  if (comparison >= 0) {
    console.log(comparison === 0 ? `Gate ${current} is already up to date.`
      : `Gate ${current} is newer than the latest GitHub release (${latest}).`);
    return;
  }
  console.log(`Updating Gate ${current} to ${latest}…`);
  if (standalone) {
    const candidate = await unpackRelease(release, AbortSignal.timeout(300_000));
    await selectDirectory(candidate.installed);
    const restart = await inspectUpdateRestartState({ isStandalone: true, root: installRoot });
    console.log(formatUpdated(latest, { restart }));
    return;
  }
  await installRelease(prefix, release);
  if (installedVersion() !== latest) throw new Error(`npm finished but Gate ${latest} was not found at ${prefix}.`);

  const restart = await inspectUpdateRestartState({ isStandalone: false, packageDir });
  console.log(formatUpdated(latest, { restart }));
}
