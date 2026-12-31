import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  defaultDataDir,
  detectExternalService,
  disableAutostart,
  disableManagedService,
  enableAutostart,
  getAutostartStatus,
  launchCommand,
  listManagedServices,
  readCliState,
  startManagedService,
  stopManagedService,
  writeCliState,
} from './autostart.js';
import { inspectRunning, installRoot, runningRecordPath, standalone } from './standalone.js';
import { installPrefix } from './update.js';
import { formatLoginLink } from './messages.js';

const execFileAsync = promisify(execFile);

export function displayUrl(host, port) {
  const h = !host || host === '0.0.0.0' || host === '127.0.0.1' || host === '::' || host === '::1'
    ? 'localhost'
    : host.includes(':') ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

export function shouldRunForeground({
  foreground = false,
  env = process.env,
  pid = process.pid,
  stdoutIsTTY = Boolean(process.stdout.isTTY),
  stdinIsTTY = Boolean(process.stdin.isTTY),
  containerMarkers = ['/.dockerenv', '/run/.containerenv'],
} = {}) {
  if (foreground || env.GATE_FOREGROUND === '1') return true;
  if (env.GATE_ACCOUNT === '1' || Boolean(env.GATE_SOCKET)) return true;
  if (!stdoutIsTTY || !stdinIsTTY) return true;
  // Real systemd services rarely have a TTY (already caught above); for TTYPath= services,
  // check SYSTEMD_EXEC_PID rather than INVOCATION_ID/JOURNAL_STREAM which desktop terminals inherit.
  if (env.SYSTEMD_EXEC_PID && env.SYSTEMD_EXEC_PID === String(pid)) return true;
  if (env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== '0' && !env.XPC_SERVICE_NAME.startsWith('application.')) return true;
  if (env.container || env.CI === 'true' || env.CI === '1') return true;
  if (containerMarkers.some((file) => existsSync(file))) return true;
  return false;
}

export function probePortAvailable(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => {
      resolve({ ok: false, code: error.code, message: error.message });
    });
    server.listen({ port: Number(port), host, exclusive: true }, () => {
      server.close(() => resolve({ ok: true }));
    });
  });
}

export function readAccessToken(dataDir, env = process.env) {
  if (env.GATE_TOKEN) return env.GATE_TOKEN;
  try {
    return readFileSync(path.join(path.resolve(dataDir), 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Fallback detection on Linux: check whether another live process owned by the current user
 * already has `<dataDir>/gate.db` open (e.g. an older direct `server/dist/index.js` run).
 */
export function findDataDirHolder(dataDir, { platform = process.platform, selfPid = process.pid } = {}) {
  if (platform !== 'linux') return null;
  const targetDb = path.resolve(dataDir, 'gate.db');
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
        if (readlinkSync(`/proc/${entry}/fd/${fd}`) === targetDb) return pid;
      } catch { /* fd closed or unreadable */ }
    }
  }
  return null;
}

function readLogTail(logFile, startOffset = 0, maxLines = 8) {
  try {
    const raw = readFileSync(logFile, 'utf8');
    const slice = startOffset > 0 && raw.length >= startOffset ? raw.slice(startOffset) : raw;
    const lines = slice.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanupStaleRecord(dataDir, expectedPid) {
  const record = runningRecordPath(dataDir);
  try {
    const parsed = JSON.parse(readFileSync(record, 'utf8'));
    if (expectedPid !== undefined && parsed.pid !== expectedPid) return;
    if (expectedPid === undefined && Number.isInteger(parsed.pid) && isPidAlive(parsed.pid)) return;
    unlinkSync(record);
  } catch { /* Missing or already removed. */ }
}

async function waitForReady(dataDir, { timeoutMs = 15_000, isExited = () => false } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const running = await inspectRunning(dataDir);
    if (running) return running;
    if (isExited()) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return inspectRunning(dataDir);
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isPidAlive(pid);
}

export async function startBackground({
  dataDir,
  port,
  host,
  explicitPort = false,
  explicitHost = false,
  env = process.env,
  platform = process.platform,
  isStandalone = Boolean(standalone),
  root = installRoot,
  execPath = process.execPath,
  gateEntry,
  systemdDirs,
  launchdDirs,
}) {
  const resolved = path.resolve(dataDir || defaultDataDir(env));
  const existing = await inspectRunning(resolved);
  if (existing) {
    const portMismatch = explicitPort && Number(port) !== existing.port;
    // If the running record is from an older Gate without `host`, treat host as unknown instead of conflicting.
    const hostMismatch = explicitHost && existing.host !== null && host !== existing.host;
    if (portMismatch || hostMismatch) {
      return {
        ok: false,
        conflict: true,
        runningUrl: displayUrl(existing.host, existing.port),
        runningHost: existing.host,
        runningPort: existing.port,
        dataDir: resolved,
        requestedPort: explicitPort ? port : undefined,
        requestedHost: explicitHost ? host : undefined,
      };
    }
    const token = readAccessToken(resolved, env);
    const baseUrl = displayUrl(existing.host, existing.port);
    return {
      ok: true,
      alreadyRunning: true,
      running: existing,
      url: baseUrl,
      loginLink: token ? formatLoginLink(baseUrl, token) : baseUrl,
    };
  }

  const currentAutostart = await getAutostartStatus(resolved, { platform, env, systemdDirs, launchdDirs });
  if (currentAutostart.state === 'external') {
    return {
      ok: false,
      externalManaged: true,
      service: currentAutostart.service,
      active: Boolean(currentAutostart.active),
      dataDir: resolved,
    };
  }

  const holderPid = findDataDirHolder(resolved, { platform });
  if (holderPid !== null) {
    return {
      ok: false,
      dataDirInUse: true,
      pid: holderPid,
      dataDir: resolved,
    };
  }

  const probe = await probePortAvailable(host, port);
  if (!probe.ok) {
    if (probe.code === 'EADDRINUSE') {
      return { ok: false, portInUse: true, port };
    }
    return { ok: false, reason: `Could not listen on ${host}:${port}: ${probe.message}` };
  }

  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const logFile = path.join(resolved, 'gate.log');
  const startOffset = existsSync(logFile) ? statSync(logFile).size : 0;

  const state = readCliState(resolved);
  const allowAutostart = state.autostart !== 'disabled'
    && currentAutostart.state !== 'unsupported'
    && !env.GATE_TOKEN;

  let autostartAfterSetup = currentAutostart;
  const wantSystemdOrLaunchd = allowAutostart && (currentAutostart.kind === 'systemd' || currentAutostart.kind === 'launchd');

  if (wantSystemdOrLaunchd) {
    const wasAlreadyEnabled = currentAutostart.state === 'enabled';
    let enabledInfo;
    try {
      enabledInfo = await enableAutostart({
        dataDir: resolved, port, host, platform, env, isStandalone, root, execPath, gateEntry, systemdDirs, launchdDirs,
      });
    } catch (error) {
      enabledInfo = { state: 'unsupported', reason: error.message };
    }
    autostartAfterSetup = enabledInfo;

    // On Linux without linger, systemd stops user@.service when the last SSH session closes.
    // Only supervise the live process through systemd when linger is enabled (scope === 'boot');
    // otherwise keep the login service enabled and start THIS session detached so closing SSH leaves Gate running.
    const canSuperviseLive = enabledInfo.state === 'enabled'
      && (enabledInfo.kind === 'launchd' || (enabledInfo.kind === 'systemd' && enabledInfo.scope === 'boot'));

    if (canSuperviseLive) {
      try {
        await startManagedService(enabledInfo, { env });
        const running = await waitForReady(resolved, { timeoutMs: 15_000 });
        if (running) {
          const token = readAccessToken(resolved, env);
          const baseUrl = displayUrl(running.host, running.port);
          return {
            ok: true,
            alreadyRunning: false,
            running,
            url: baseUrl,
            loginLink: token ? formatLoginLink(baseUrl, token) : baseUrl,
            autostart: enabledInfo,
            logFile,
          };
        }
        await stopManagedService(enabledInfo, { dataDir: resolved, env });
        if (!wasAlreadyEnabled) {
          await disableAutostart(resolved, { platform, env, persistPreference: false });
        }
        return {
          ok: false,
          reason: readLogTail(logFile, startOffset) || 'Gate did not respond in time.',
          logFile,
        };
      } catch (error) {
        if (!wasAlreadyEnabled) {
          await disableAutostart(resolved, { platform, env, persistPreference: false });
        }
        return {
          ok: false,
          reason: readLogTail(logFile, startOffset) || error.message,
          logFile,
        };
      }
    }
  }

  // Detached background launch (used when autostart is disabled, unsupported, GATE_TOKEN is set,
  // Linux without linger, or on Windows).
  const cmdSpec = launchCommand({ port, host, dataDir: resolved, platform, isStandalone, root, execPath, gateEntry });
  const fd = openSync(logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(cmdSpec.command, cmdSpec.args, {
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: { ...env, GATE_FOREGROUND: '1' },
    });
    child.unref();
  } finally {
    closeSync(fd);
  }

  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { exited = true; });

  const running = await waitForReady(resolved, { timeoutMs: 15_000, isExited: () => exited });
  if (!running) {
    if (wantSystemdOrLaunchd && currentAutostart.state !== 'enabled' && autostartAfterSetup.state === 'enabled') {
      await disableAutostart(resolved, { platform, env, persistPreference: false });
    }
    const tail = readLogTail(logFile, startOffset);
    return {
      ok: false,
      reason: tail || 'Gate exited before becoming ready.',
      logFile,
    };
  }

  writeCliState(resolved, { port: String(running.port), host: String(running.host ?? host) });

  let finalAutostart = autostartAfterSetup;
  if (allowAutostart && currentAutostart.kind === 'windows-run') {
    try {
      finalAutostart = await enableAutostart({
        dataDir: resolved, port: running.port, host: running.host ?? host, platform, env, isStandalone, root, execPath, gateEntry,
      });
    } catch (error) {
      finalAutostart = { state: 'unsupported', reason: error.message };
    }
  }

  const token = readAccessToken(resolved, env);
  const baseUrl = displayUrl(running.host ?? host, running.port);
  return {
    ok: true,
    alreadyRunning: false,
    running,
    url: baseUrl,
    loginLink: token ? formatLoginLink(baseUrl, token) : baseUrl,
    autostart: finalAutostart,
    logFile,
  };
}

export async function stopInstance(dataDir, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(dataDir || defaultDataDir(env));
  const running = await inspectRunning(resolved);
  if (!running) {
    cleanupStaleRecord(resolved);
    return { stopped: false };
  }

  if (running.service) {
    await stopManagedService(running.service, { dataDir: resolved, env });
    if (await waitForExit(running.pid, 6_000)) {
      cleanupStaleRecord(resolved, running.pid);
      return { stopped: true };
    }
  }

  if (platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(running.pid), '/T', '/F'], { env, timeout: 5_000 });
    } catch {
      try { process.kill(running.pid); } catch { /* already exited */ }
    }
  } else {
    try { process.kill(running.pid, 'SIGTERM'); } catch { /* already exited */ }
  }

  if (await waitForExit(running.pid, 6_000)) {
    cleanupStaleRecord(resolved, running.pid);
    return { stopped: true };
  }

  try { process.kill(running.pid, 'SIGKILL'); } catch { /* already exited */ }
  const gone = await waitForExit(running.pid, 2_000);
  if (gone) {
    cleanupStaleRecord(resolved, running.pid);
    return { stopped: true };
  }
  return { stopped: false, error: `Process ${running.pid} did not exit.` };
}

function serviceBelongsToInstall(service, { isStandalone, root, binDir, npmPrefix, resolvedData }) {
  if (path.resolve(service.dataDir) === resolvedData) return true;
  const execText = `${service.command || ''} ${service.execLine || ''}`;
  if (isStandalone) {
    const resolvedRoot = path.resolve(root);
    if (execText.includes(resolvedRoot)) return true;
    if (binDir && execText.includes(path.join(path.resolve(binDir), 'gate'))) return true;
    return false;
  }
  if (npmPrefix) {
    return execText.includes(path.resolve(npmPrefix));
  }
  return false;
}

export function npmUninstallInvocation({ platform = process.platform, execPath = process.execPath, npmPrefix }) {
  const args = ['uninstall', '-g', '--prefix', npmPrefix, '@marukohe/gate'];
  if (platform === 'win32') {
    const nodeDir = path.dirname(execPath);
    // Avoid execFile('npm.cmd') which fails with EINVAL on Node 18.20.2+ / 20.12.2+.
    return {
      command: execPath,
      args: [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args],
    };
  }
  return { command: 'npm', args };
}

export async function uninstallGate({
  dataDir,
  purge = false,
  env = process.env,
  platform = process.platform,
  isStandalone = Boolean(standalone),
  root = installRoot,
  binDir,
  execPath = process.execPath,
  npmPrefixOverride,
  systemdDirs,
  launchdDirs,
  stopFn = stopInstance,
  runCmd = execFileAsync,
} = {}) {
  const resolvedData = path.resolve(dataDir || defaultDataDir(env));
  const home = env.HOME || env.USERPROFILE || '';
  const resolvedBinDir = binDir || env.GATE_BIN_DIR || (home ? path.join(home, '.local', 'bin') : '');

  let npmPrefix = npmPrefixOverride ?? null;
  if (!isStandalone && npmPrefix === null) {
    try { npmPrefix = installPrefix(); } catch { /* Source checkout. */ }
  }

  // Find every Gate-managed autostart service pointing at this installation (across all data dirs).
  const allManaged = await listManagedServices({ platform, env, systemdDirs, launchdDirs });
  const ownedServices = allManaged.filter((svc) =>
    serviceBelongsToInstall(svc, { isStandalone, root, binDir: resolvedBinDir, npmPrefix, resolvedData }),
  );

  // Stop every running instance owned by this installation before deleting any files.
  const dirsToStop = [...new Set([resolvedData, ...ownedServices.map((s) => path.resolve(s.dataDir))])];
  for (const dir of dirsToStop) {
    const stopRes = await stopFn(dir, { env, platform });
    if (stopRes?.error) {
      throw new Error(`Could not stop Gate for ${dir}: ${stopRes.error} Nothing was deleted.`);
    }
  }

  const external = detectExternalService(resolvedData, { platform, env, systemdDirs, launchdDirs });

  // Remove all managed autostart services belonging to this installation (never touching external services).
  const removedServices = [];
  for (const svc of ownedServices) {
    await disableManagedService(svc, { env });
    removedServices.push(svc.name);
  }
  await disableAutostart(resolvedData, { platform, env, persistPreference: false });

  let manualNote = null;
  if (isStandalone) {
    if (platform === 'win32') {
      const escapedRoot = root.replace(/'/g, "''");
      try {
        await runCmd('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $n=($p -split ';' | Where-Object { $_ -and $_ -ne '${escapedRoot}' }) -join ';'; [Environment]::SetEnvironmentVariable('Path',$n,'User') }`,
        ], { env, timeout: 10_000 });
      } catch { /* Best effort Path cleanup. */ }
      const child = spawn('cmd.exe', ['/c', `ping -n 2 127.0.0.1 >nul & rmdir /s /q "${root}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else {
      const launcherLink = path.join(resolvedBinDir, 'gate');
      const expectedTarget = path.join(root, 'gate');
      try {
        if (lstatSync(launcherLink).isSymbolicLink() && path.resolve(resolvedBinDir, readlinkSync(launcherLink)) === path.resolve(expectedTarget)) {
          unlinkSync(launcherLink);
        }
      } catch { /* Missing or not owned by Gate. */ }
      rmSync(root, { recursive: true, force: true });
    }
  } else if (npmPrefix) {
    const inv = npmUninstallInvocation({ platform, execPath, npmPrefix });
    await runCmd(inv.command, inv.args, { env, timeout: 60_000 });
  } else {
    manualNote = 'Stopped Gate and removed autostart. Remove your source checkout directory manually to finish uninstalling.';
  }

  if (purge) {
    rmSync(resolvedData, { recursive: true, force: true });
  }

  return {
    dataDir: resolvedData,
    purged: Boolean(purge),
    externalService: external?.name || null,
    removedServices,
    manualNote,
  };
}
