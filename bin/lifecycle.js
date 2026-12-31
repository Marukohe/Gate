import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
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
import { inspectRunning, installRoot, probeRunningState, runningRecordPath, standalone, standaloneManifestPath } from './standalone.js';
import { installPrefix } from './update.js';
import { formatLoginLink } from './messages.js';

const execFileAsync = promisify(execFile);

function canonicalPath(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

function pathIsInside(candidate, baseDir) {
  if (!candidate || !baseDir) return false;
  const rel = path.relative(canonicalPath(baseDir), canonicalPath(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isDangerousDirectory(dir, env = process.env) {
  const canon = canonicalPath(dir);
  if (path.dirname(canon) === canon) return true; // filesystem root
  const home = env.HOME || env.USERPROFILE || '';
  if (home) {
    const canonHome = canonicalPath(home);
    if (canon === canonHome) return true;
    for (const sub of ['Downloads', 'Desktop', 'Documents', 'Library', 'AppData']) {
      if (canon === path.join(canonHome, sub)) return true;
    }
  }
  const sysDirs = ['/tmp', '/var', '/usr', '/opt', '/etc', '/home', '/Users', '/root', '/bin', '/sbin'];
  if (sysDirs.includes(canon)) return true;
  return false;
}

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

async function verifyAccessToken(probeUrl, token) {
  if (!probeUrl || !token) return false;
  try {
    const res = await fetch(probeUrl + '/api/auth', {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.authenticated === true;
  } catch {
    return false;
  }
}

export async function resolveVerifiedToken(dataDir, probeUrl, env = process.env) {
  const candidates = [];
  try {
    const fileToken = readFileSync(path.join(path.resolve(dataDir), 'token'), 'utf8').trim();
    if (fileToken) candidates.push(fileToken);
  } catch { /* no token file */ }
  if (env.GATE_TOKEN && !candidates.includes(env.GATE_TOKEN)) {
    candidates.push(env.GATE_TOKEN);
  }
  for (const candidate of candidates) {
    if (await verifyAccessToken(probeUrl, candidate)) return candidate;
  }
  return null;
}

/**
 * Fallback detection on Linux: check whether another live process owned by the current user
 * already has `<dataDir>/gate.db` open (e.g. an older direct `server/dist/index.js` run or paused Gate).
 */
export function findDataDirHolder(dataDir, { platform = process.platform, selfPid = process.pid } = {}) {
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
  const probed = await probeRunningState(resolved);
  if (probed.state === 'unresponsive') {
    return {
      ok: false,
      dataDirInUse: true,
      pid: probed.pid,
      dataDir: resolved,
    };
  }
  if (probed.state === 'running') {
    const existing = probed.info;
    const portMismatch = explicitPort && Number(port) !== existing.port;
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
    const baseUrl = displayUrl(existing.host, existing.port);
    const verifiedToken = await resolveVerifiedToken(resolved, existing.url, env);
    return {
      ok: true,
      alreadyRunning: true,
      running: existing,
      url: baseUrl,
      loginLink: verifiedToken ? formatLoginLink(baseUrl, verifiedToken) : null,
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

    const canSuperviseLive = enabledInfo.state === 'enabled'
      && (enabledInfo.kind === 'launchd' || (enabledInfo.kind === 'systemd' && enabledInfo.scope === 'boot'));

    if (canSuperviseLive) {
      try {
        await startManagedService(enabledInfo, { env });
        const running = await waitForReady(resolved, { timeoutMs: 15_000 });
        if (running) {
          const baseUrl = displayUrl(running.host, running.port);
          const verifiedToken = await resolveVerifiedToken(resolved, running.url, env);
          return {
            ok: true,
            alreadyRunning: false,
            running,
            url: baseUrl,
            loginLink: verifiedToken ? formatLoginLink(baseUrl, verifiedToken) : null,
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

  const baseUrl = displayUrl(running.host ?? host, running.port);
  const verifiedToken = await resolveVerifiedToken(resolved, running.url, env);
  return {
    ok: true,
    alreadyRunning: false,
    running,
    url: baseUrl,
    loginLink: verifiedToken ? formatLoginLink(baseUrl, verifiedToken) : null,
    autostart: finalAutostart,
    logFile,
  };
}

export async function stopInstance(dataDir, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(dataDir || defaultDataDir(env));
  const probed = await probeRunningState(resolved);

  if (probed.state === 'unresponsive') {
    return {
      stopped: false,
      error: `Gate (PID ${probed.pid}) did not respond and could not be confirmed stopped.`,
    };
  }

  if (probed.state === 'stopped') {
    const holderPid = findDataDirHolder(resolved, { platform });
    if (holderPid !== null) {
      return {
        stopped: false,
        error: `Process ${holderPid} is still using ${path.join(resolved, 'gate.db')}; stop it manually first.`,
      };
    }
    cleanupStaleRecord(resolved);
    return { stopped: false };
  }

  const running = probed.info;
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
  const candidates = [service.command, ...(service.args || []).slice(0, 1)].filter(Boolean);
  if (isStandalone) {
    for (const candidate of candidates) {
      if (pathIsInside(candidate, root)) return true;
      if (binDir) {
        const expectedBin = path.join(path.resolve(binDir), 'gate');
        if (path.resolve(candidate) === expectedBin && pathIsInside(candidate, root)) return true;
      }
    }
    return false;
  }
  if (npmPrefix) {
    return candidates.some((candidate) => pathIsInside(candidate, npmPrefix));
  }
  return path.resolve(service.dataDir) === resolvedData;
}

export function validateStandaloneInstallRoot(root, { manifestPath, env = process.env } = {}) {
  if (!root) return { ok: false, reason: 'Install root is empty.' };
  const resolvedRoot = path.resolve(root);
  if (isDangerousDirectory(resolvedRoot, env)) {
    return { ok: false, reason: `Refusing to delete unsafe directory: ${resolvedRoot}` };
  }
  if (manifestPath) {
    const versionDir = path.dirname(path.resolve(manifestPath));
    const versionsDir = path.dirname(versionDir);
    const derivedRoot = path.dirname(versionsDir);
    if (path.basename(versionsDir) !== 'versions' || canonicalPath(derivedRoot) !== canonicalPath(resolvedRoot)) {
      return {
        ok: false,
        reason: `Unrecognized standalone install layout at ${resolvedRoot} (manually extracted archive?). Remove it manually.`,
      };
    }
  }
  if (!existsSync(path.join(resolvedRoot, 'versions')) || !existsSync(path.join(resolvedRoot, 'current'))) {
    return {
      ok: false,
      reason: `Directory ${resolvedRoot} does not look like a Gate standalone installation (missing versions/current). Remove it manually.`,
    };
  }
  return { ok: true, resolvedRoot };
}

function removeOwnedStandaloneFiles(resolvedRoot) {
  const knownTop = new Set(['versions', 'current', 'bin', 'gate', 'gate.cmd']);
  const isTransient = (name) => name.startsWith('current.') || name.startsWith('gate.tmp.');
  const kept = [];

  for (const entry of readdirSync(resolvedRoot)) {
    const full = path.join(resolvedRoot, entry);
    if (entry === 'bin') {
      try {
        for (const binEntry of readdirSync(full)) {
          if (binEntry === 'gate-runtime' || binEntry.startsWith('gate-runtime.')) {
            rmSync(path.join(full, binEntry), { force: true });
          } else {
            kept.push(`bin/${binEntry}`);
          }
        }
        if (readdirSync(full).length === 0) rmdirSync(full);
      } catch { /* ignore */ }
    } else if (knownTop.has(entry) || isTransient(entry)) {
      rmSync(full, { recursive: true, force: true });
    } else {
      kept.push(entry);
    }
  }

  if (kept.length === 0) {
    try { rmdirSync(resolvedRoot); } catch { /* ignore */ }
  }
  return kept;
}

function purgeOwnedDataFiles(resolvedData, env = process.env) {
  if (isDangerousDirectory(resolvedData, env)) {
    throw new Error(`Refusing to purge unsafe directory: ${resolvedData}`);
  }
  if (!existsSync(resolvedData)) return [];
  const entries = readdirSync(resolvedData);
  const markers = ['gate.db', 'token', 'standalone-running.json', 'cli-state.json'];
  if (entries.length > 0 && !entries.some((e) => markers.includes(e))) {
    throw new Error(`Refusing to purge ${resolvedData}: it does not appear to be a Gate data directory.`);
  }
  const known = new Set([
    'gate.db', 'gate.db-wal', 'gate.db-shm',
    'token', 'gate.log', 'standalone-running.json', 'cli-state.json',
    'cache', 'attachments', 'apns', 'account-v1', 'apns-key.p8', 'vapid.json',
  ]);
  const isOwned = (name) => known.has(name) || /^autostart(?:-[a-f0-9]{8})?\.vbs$/i.test(name);
  const kept = [];
  for (const entry of entries) {
    if (isOwned(entry)) {
      rmSync(path.join(resolvedData, entry), { recursive: true, force: true });
    } else {
      kept.push(entry);
    }
  }
  if (kept.length === 0) {
    try { rmdirSync(resolvedData); } catch { /* ignore */ }
  }
  return kept;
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
  manifestPath = standalone ? standaloneManifestPath : undefined,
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

  // Validate standalone root and --purge target BEFORE stopping or mutating anything!
  let validatedRoot = null;
  if (isStandalone) {
    const check = validateStandaloneInstallRoot(root, { manifestPath, env });
    if (!check.ok) throw new Error(check.reason);
    validatedRoot = check.resolvedRoot;
  }
  if (purge && isDangerousDirectory(resolvedData, env)) {
    throw new Error(`Refusing to purge unsafe directory: ${resolvedData}`);
  }
  if (purge && existsSync(resolvedData)) {
    const entries = readdirSync(resolvedData);
    const markers = ['gate.db', 'token', 'standalone-running.json', 'cli-state.json'];
    if (entries.length > 0 && !entries.some((e) => markers.includes(e))) {
      throw new Error(`Refusing to purge ${resolvedData}: it does not appear to be a Gate data directory.`);
    }
  }

  // Find every Gate-managed autostart service pointing strictly at this installation.
  const allManaged = await listManagedServices({ platform, env, systemdDirs, launchdDirs });
  const ownedServices = allManaged.filter((svc) =>
    serviceBelongsToInstall(svc, { isStandalone, root: validatedRoot || root, binDir: resolvedBinDir, npmPrefix, resolvedData }),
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

  // Remove all managed autostart services belonging strictly to this installation.
  const removedServices = [];
  for (const svc of ownedServices) {
    if (await disableManagedService(svc, { env })) {
      removedServices.push(svc.name);
    }
  }
  // Only disable the requested dataDir's own service if it wasn't already removed AND belongs to this install (or has no conflicting install).
  const ownConflict = allManaged.some((svc) => path.resolve(svc.dataDir) === resolvedData && !ownedServices.includes(svc));
  if (!ownConflict) {
    await disableAutostart(resolvedData, { platform, env, persistPreference: false });
  }

  let manualNote = null;
  let keptProgramFiles = [];
  if (isStandalone && validatedRoot) {
    if (platform === 'win32') {
      const escapedRoot = validatedRoot.replace(/'/g, "''");
      try {
        await runCmd('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $n=($p -split ';' | Where-Object { $_ -and $_ -ne '${escapedRoot}' }) -join ';'; [Environment]::SetEnvironmentVariable('Path',$n,'User') }`,
        ], { env, timeout: 10_000 });
      } catch { /* Best effort Path cleanup. */ }
      // Only remove known Gate subdirectories/files in the delayed Windows cleanup, then rmdir if empty.
      const cmdLine = `ping -n 2 127.0.0.1 >nul & rmdir /s /q "${path.join(validatedRoot, 'versions')}" 2>nul & del /f /q "${path.join(validatedRoot, 'current')}" "${path.join(validatedRoot, 'gate.cmd')}" 2>nul & rmdir "${validatedRoot}" 2>nul`;
      const child = spawn('cmd.exe', ['/c', cmdLine], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else {
      const launcherLink = path.join(resolvedBinDir, 'gate');
      const expectedTarget = path.join(validatedRoot, 'gate');
      try {
        if (lstatSync(launcherLink).isSymbolicLink() && path.resolve(resolvedBinDir, readlinkSync(launcherLink)) === path.resolve(expectedTarget)) {
          unlinkSync(launcherLink);
        }
      } catch { /* Missing or not owned by Gate. */ }
      keptProgramFiles = removeOwnedStandaloneFiles(validatedRoot);
    }
  } else if (npmPrefix) {
    const inv = npmUninstallInvocation({ platform, execPath, npmPrefix });
    await runCmd(inv.command, inv.args, { env, timeout: 60_000 });
  } else {
    manualNote = 'Stopped Gate and removed autostart. Remove your source checkout directory manually to finish uninstalling.';
  }

  let keptDataFiles = [];
  if (purge) {
    keptDataFiles = purgeOwnedDataFiles(resolvedData, env);
  }

  return {
    dataDir: resolvedData,
    purged: Boolean(purge),
    externalService: external?.name || null,
    removedServices,
    keptProgramFiles,
    keptDataFiles,
    manualNote,
  };
}
