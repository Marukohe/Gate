import { fork } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, installRelease, installedVersion, latestRelease, packageDir } from './update.js';

import { randomBytes } from 'node:crypto';
import { standalone, unpackRelease, selectDirectory, activeDirectory, stableRuntimePath, syncStableRuntime, runningRecordPath } from './standalone.js';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';

const entry = fileURLToPath(new URL('../server/dist/index.js', import.meta.url));
const clean = (candidate) => rm(candidate.root, { recursive: true, force: true }).catch(console.error);

async function stageRelease(prefix, release, signal) {
  if (standalone) return unpackRelease(release, signal);
  const dataDir = await realpath(process.env.GATE_DATA_DIR || path.join(homedir(), '.gate'));
  const relativeData = path.relative(await realpath(packageDir), dataDir);
  if (relativeData !== '..' && !relativeData.startsWith('..' + path.sep) && !path.isAbsolute(relativeData)) {
    throw new Error('Move the Gate data directory outside the npm package before updating.');
  }
  const root = await mkdtemp(path.join(path.dirname(packageDir), '.gate-update-'));
  const installed = path.join(root, path.relative(prefix, packageDir));
  try {
    await installRelease(root, release, signal);
    const manifest = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
    if (manifest.name !== '@marukohe/gate' || manifest.version !== release.version) {
      throw new Error('The installed package does not match the selected release.');
    }
    await Promise.all(['server/dist/index.js', 'client/dist/index.html'].map((file) => access(path.join(installed, file))));
    return { root, installed, previous: path.join(root, 'previous'), version: release.version };
  } catch (error) {
    await clean({ root });
    throw error;
  }
}

export function serve(prefix) {
  const cwd = process.cwd();
  let status = { version: installedVersion(), latestVersion: null, phase: 'idle' };
  let release;
  let staged;
  let activated;
  let worker;
  let installation;
  let stopping = false;
  let recorded = false;
  const proofKey = randomBytes(32).toString('hex');
  const managedRaw = process.env.GATE_MANAGED_SERVICE || '';
  const managedColon = managedRaw.indexOf(':');
  const managedService = managedColon > 0
    ? { kind: managedRaw.slice(0, managedColon), name: managedRaw.slice(managedColon + 1) }
    : null;
  function send(message) {
    if (worker?.connected) worker.send(message, () => {});
  }
  function publish(patch) {
    status = { ...status, ...patch };
    send({ type: 'gate:update-status', status });
  }
  function fail(error) {
    if (!stopping) publish({ phase: 'failed', error: error.message });
  }
  async function check() {
    if (!['idle', 'failed'].includes(status.phase)) return;
    publish({ phase: 'checking', error: undefined });
    try {
      release = await latestRelease();
      publish({ phase: 'idle', latestVersion: release.version });
    } catch (error) { fail(error); }
  }
  async function install() {
    if (!['idle', 'failed'].includes(status.phase) || !release || compareVersions(release.version, status.version) <= 0) return;
    publish({ phase: 'installing', error: undefined });
    installation = new AbortController();
    const timeoutError = new Error('Update timed out after 5 minutes while downloading or installing. Check your network or proxy settings.');
    const timeout = setTimeout(() => installation.abort(timeoutError), 300_000);
    try {
      const candidate = await stageRelease(prefix, release, installation.signal);
      if (stopping) { await clean(candidate); return; }
      staged = candidate;
      publish({ phase: 'waiting' });
      send({ type: 'gate:prepare-update' });
    } catch (error) {
      const reason = installation.signal.aborted && installation.signal.reason instanceof Error
        ? installation.signal.reason : error;
      fail(reason);
    }
    finally { clearTimeout(timeout); installation = undefined; }
  }
  function restart() {
    if (status.phase !== 'waiting' || !staged) return;
    publish({ phase: 'restarting' });
    const child = worker;
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.once('close', () => clearTimeout(timeout));
  }
  async function activate(candidate) {
    if (standalone) {
      if (activeDirectory() !== candidate.previous) throw new Error('Another update changed the active version.');
      await selectDirectory(candidate.installed);
      activated = candidate;
      return;
    }
    if (installedVersion() !== status.version) throw new Error('Gate was updated by another process. Restart it to load that version.');
    await rename(packageDir, candidate.previous);
    try { await rename(candidate.installed, packageDir); }
    catch (error) { await rename(candidate.previous, packageDir); throw error; }
    activated = candidate;
  }
  async function exited(code, signal) {
    if (stopping) {
      const remaining = staged ?? activated;
      if (remaining && !(standalone && activated)) await clean(remaining);
      return;
    }
    try {
      if (activated) {
        // The new worker exited before it could listen. Restore the previous package at the same prefix.
        if (standalone) await selectDirectory(activated.previous);
        else {
          await rename(packageDir, path.join(activated.root, 'failed'));
          await rename(activated.previous, packageDir);
        }
        await clean(activated); activated = undefined;
        fail(new Error('The new Gate could not start. The previous version was restored.'));
        if (!stopping) launch();
      } else if (staged && status.phase === 'restarting') {
        const candidate = staged;
        staged = undefined;
        try { await activate(candidate); }
        catch (error) {
          // Keep the backup if it could not be moved back into place.
          await access(candidate.previous).then(() => {}, () => clean(candidate));
          fail(error);
        }
        if (!stopping) launch();
        else if (activated && !standalone) await clean(activated);
      } else {
        stopping = true;
        installation?.abort();
        if (staged) await clean(staged);
        process.exitCode = code ?? (signal ? 1 : 0);
      }
    } catch (error) {
      console.error('Gate could not restore the previous installation.', error);
      process.exitCode = 1;
    }
  }
  function launch() {
    const directory = standalone && activeDirectory();
    const isBun = Boolean(directory) || 'Bun' in globalThis;
    const child = fork(directory ? path.join(directory, 'server/dist/index.js') : entry, [], {
      ...(directory ? { execPath: stableRuntimePath(directory), execArgv: ['--smol'] } : isBun ? { execArgv: ['--smol'] } : {}),
      cwd,
      env: {
        ...process.env,
        ...(prefix ? { GATE_UPDATE_WORKER: '1' } : {}),
        GATE_INSTANCE_KEY: proofKey,
      },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    worker = child;
    const startup = activated && setTimeout(() => child.kill('SIGTERM'), 30_000);
    child.on('message', (message) => {
      if (stopping) return;
      switch (message?.type) {
        case 'gate:ready':
          if (startup) clearTimeout(startup);
          {
            const dataDir = process.env.GATE_DATA_DIR || path.join(homedir(), '.gate');
            mkdirSync(dataDir, { recursive: true, mode: 0o700 });
            const record = runningRecordPath(dataDir);
            const bindHost = process.env.HOST || '0.0.0.0';
            const port = Number(process.env.PORT || '3030');
            const probeHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost === '::' ? '::1' : bindHost;
            const url = 'http://' + (probeHost.includes(':') ? '[' + probeHost + ']' : probeHost) + ':' + port;
            writeFileSync(record, JSON.stringify({
              pid: process.pid,
              url,
              host: bindHost,
              port,
              dataDir: path.resolve(dataDir),
              startedAt: Date.now(),
              key: proofKey,
              service: managedService,
            }), { mode: 0o600 });
            if (!recorded) {
              recorded = true;
              process.once('exit', () => {
                try { if (JSON.parse(readFileSync(record, 'utf8')).pid === process.pid) unlinkSync(record); } catch { /* gone */ }
              });
            }
          }
          if (activated) {
            const candidate = activated;
            activated = undefined;
            publish({ version: candidate.version, phase: 'idle', error: undefined });
            if (!standalone) void clean(candidate);
          } else publish({});
          break;
        case 'gate:check-update': void check(); break;
        case 'gate:install-update': void install(); break;
        case 'gate:update-ready': restart(); break;
      }
    });
    child.once('error', (error) => console.error('Gate server process error.', error));
    child.once('close', (code, signal) => {
      if (startup) clearTimeout(startup);
      void exited(code, signal);
    });
  }
  const wait = setInterval(() => {
    if (status.phase === 'waiting') send({ type: 'gate:prepare-update' });
  }, 1_000);
  wait.unref();
  let stoppingAt = 0;
  let forceKill;
  const shutdown = (signal) => {
    if (stopping) {
      if (Date.now() - stoppingAt > 250) {
        clearTimeout(forceKill);
        try { worker?.kill('SIGKILL'); } catch { /* exited */ }
        process.exit(signal === 'SIGINT' ? 130 : 143);
      }
      return;
    }
    stopping = true;
    stoppingAt = Date.now();
    installation?.abort();
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      try { worker.kill('SIGTERM'); } catch { /* exited */ }
      forceKill = setTimeout(() => {
        try { worker?.kill('SIGKILL'); } catch { /* exited */ }
        process.exit(0);
      }, 5_000);
      forceKill.unref();
      worker.once('close', () => clearTimeout(forceKill));
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (standalone) {
    void syncStableRuntime(activeDirectory()).catch(() => {}).finally(() => { if (!stopping) launch(); });
  } else {
    launch();
  }
}
