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
import { findGateDataDirHolder, findOwnedGateProcesses, inspectRunning, installRoot, probeRunningState, runningRecordPath, standalone, standaloneManifestPath } from './standalone.js';
import { installPrefix } from './update.js';
import { formatUnresponsiveGate } from './messages.js';
import { resolveLinkPresentation } from './network.js';

const execFileAsync = promisify(execFile);

export { findGateDataDirHolder as findDataDirHolder };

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

function removeStaleRecord(dataDir, expectedPid) {
  const record = runningRecordPath(dataDir);
  try {
    if (expectedPid !== undefined) {
      const parsed = JSON.parse(readFileSync(record, 'utf8'));
      if (parsed.pid !== expectedPid) return;
    }
    unlinkSync(record);
  } catch { /* Missing or already removed. */ }
}

async function waitForReady(dataDir, { timeoutMs = 15_000, isExited = () => false, platform, env } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const running = await inspectRunning(dataDir, { platform, env });
    if (running) return running;
    if (isExited()) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return inspectRunning(dataDir, { platform, env });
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
  probeOptions,
  networkOptions,
  lanIp,
}) {
  const resolved = path.resolve(dataDir || defaultDataDir(env));
  const probed = await probeRunningState(resolved, { platform, env, ...probeOptions });
  if (probed.state === 'unresponsive') {
    return {
      ok: false,
      unresponsive: true,
      pid: probed.pid,
      dataDir: resolved,
    };
  }
  if (probed.state === 'holder') {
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
    const presentation = verifiedToken
      ? resolveLinkPresentation({
          host: existing.host,
          port: existing.port,
          token: verifiedToken,
          env,
          platform,
          lanIp,
          networkOptions,
        })
      : null;
    return {
      ok: true,
      alreadyRunning: true,
      running: existing,
      url: baseUrl,
      loginLink: presentation?.primaryLink ?? null,
      presentation,
    };
  }

  // Confirmed stopped: discard any stale running record before starting.
  removeStaleRecord(resolved);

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
        const running = await waitForReady(resolved, { timeoutMs: 15_000, platform, env });
        if (running) {
          const baseUrl = displayUrl(running.host, running.port);
          const verifiedToken = await resolveVerifiedToken(resolved, running.url, env);
          const presentation = verifiedToken
            ? resolveLinkPresentation({
                host: running.host ?? host,
                port: running.port,
                token: verifiedToken,
                env,
                platform,
                lanIp,
                networkOptions,
              })
            : null;
          return {
            ok: true,
            alreadyRunning: false,
            running,
            url: baseUrl,
            loginLink: presentation?.primaryLink ?? null,
            presentation,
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

  const running = await waitForReady(resolved, { timeoutMs: 15_000, isExited: () => exited, platform, env });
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
  const presentation = verifiedToken
    ? resolveLinkPresentation({
        host: running.host ?? host,
        port: running.port,
        token: verifiedToken,
        env,
        platform,
        lanIp,
        networkOptions,
      })
    : null;
  return {
    ok: true,
    alreadyRunning: false,
    running,
    url: baseUrl,
    loginLink: presentation?.primaryLink ?? null,
    presentation,
    autostart: finalAutostart,
    logFile,
  };
}

export async function stopInstance(dataDir, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(dataDir || defaultDataDir(env));
  const probed = await probeRunningState(resolved, { platform, env, ...options.probeOptions });

  if (probed.state === 'unresponsive') {
    return {
      stopped: false,
      error: formatUnresponsiveGate({ pid: probed.pid, dataDir: resolved }),
    };
  }

  if (probed.state === 'holder') {
    return {
      stopped: false,
      error: `Gate (PID ${probed.pid}) for ${resolved} is still running without a managed running record. Stop PID ${probed.pid} manually.`,
    };
  }

  if (probed.state === 'stopped') {
    removeStaleRecord(resolved);
    return { stopped: false };
  }

  const running = probed.info;
  if (running.service) {
    await stopManagedService(running.service, { dataDir: resolved, env });
    if (await waitForExit(running.pid, 6_000)) {
      removeStaleRecord(resolved, running.pid);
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
    removeStaleRecord(resolved, running.pid);
    return { stopped: true };
  }

  try { process.kill(running.pid, 'SIGKILL'); } catch { /* already exited */ }
  const gone = await waitForExit(running.pid, 2_000);
  if (gone) {
    removeStaleRecord(resolved, running.pid);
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

const TOP_TEMP_RE = /^(?:current|gate)\.tmp\.\d+$|^current\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIN_TEMP_RE = /^gate-runtime(?:\.tmp\.\d+|\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function isRegularFile(filePath) {
  try { return lstatSync(filePath).isFile(); } catch { return false; }
}

function isRealDirectory(dirPath) {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch { return false; }
}

function isGateVersionDirectory(dirPath) {
  if (!isRealDirectory(dirPath)) return false;
  const manifestFile = path.join(dirPath, 'standalone.json');
  if (!isRegularFile(manifestFile)) return false;
  try {
    const meta = JSON.parse(readFileSync(manifestFile, 'utf8'));
    if (typeof meta?.asset !== 'string' || !meta.asset.startsWith('gate-bun-')) return false;
    if (typeof meta?.version !== 'string' || !/^\d+\.\d+\.\d+/.test(meta.version)) return false;
  } catch {
    return false;
  }
  return isRegularFile(path.join(dirPath, 'bin', 'gate.js'))
    || isRegularFile(path.join(dirPath, 'runtime'))
    || isRegularFile(path.join(dirPath, 'runtime.exe'));
}

export function planStandaloneRemoval(resolvedRoot) {
  const removeFiles = [];
  const removeVersionDirs = [];
  const kept = [];
  let binAllOwned = true;
  let versionsAllOwned = true;

  for (const entry of readdirSync(resolvedRoot)) {
    const full = path.join(resolvedRoot, entry);
    if (entry === 'bin') {
      if (!isRealDirectory(full)) {
        kept.push(entry);
        binAllOwned = false;
        continue;
      }
      for (const binEntry of readdirSync(full)) {
        const binFull = path.join(full, binEntry);
        if ((binEntry === 'gate-runtime' || BIN_TEMP_RE.test(binEntry)) && isRegularFile(binFull)) {
          removeFiles.push(binFull);
        } else {
          kept.push(`bin/${binEntry}`);
          binAllOwned = false;
        }
      }
    } else if (entry === 'versions') {
      if (!isRealDirectory(full)) {
        kept.push(entry);
        versionsAllOwned = false;
        continue;
      }
      for (const verEntry of readdirSync(full)) {
        const verFull = path.join(full, verEntry);
        if (isGateVersionDirectory(verFull)) {
          removeVersionDirs.push(verFull);
        } else {
          kept.push(`versions/${verEntry}`);
          versionsAllOwned = false;
        }
      }
    } else if ((entry === 'current' || entry === 'gate' || entry === 'gate.cmd' || TOP_TEMP_RE.test(entry)) && isRegularFile(full)) {
      removeFiles.push(full);
    } else {
      kept.push(entry);
    }
  }

  return {
    removeFiles,
    removeVersionDirs,
    kept,
    removeBinDir: binAllOwned && isRealDirectory(path.join(resolvedRoot, 'bin')),
    removeVersionsDir: versionsAllOwned && isRealDirectory(path.join(resolvedRoot, 'versions')),
    removeRootDir: kept.length === 0,
  };
}

function executeStandaloneRemoval(resolvedRoot, plan) {
  for (const file of plan.removeFiles) {
    rmSync(file, { force: true });
  }
  for (const verDir of plan.removeVersionDirs) {
    rmSync(verDir, { recursive: true, force: true });
  }
  if (plan.removeBinDir) {
    try { rmdirSync(path.join(resolvedRoot, 'bin')); } catch { /* ignore */ }
  }
  if (plan.removeVersionsDir) {
    try { rmdirSync(path.join(resolvedRoot, 'versions')); } catch { /* ignore */ }
  }
  if (plan.removeRootDir) {
    try { rmdirSync(resolvedRoot); } catch { /* ignore */ }
  }
  return plan.kept;
}

function findOverlappingDeletionTarget(protectedDirs, plan, resolvedRoot) {
  const deletionTargets = [
    ...plan.removeFiles,
    ...plan.removeVersionDirs,
    ...(plan.removeBinDir ? [path.join(resolvedRoot, 'bin')] : []),
    ...(plan.removeVersionsDir ? [path.join(resolvedRoot, 'versions')] : []),
    ...(plan.removeRootDir ? [resolvedRoot] : []),
  ];
  for (const dir of protectedDirs) {
    const resolvedDir = path.resolve(dir);
    const canonDir = canonicalPath(dir);
    for (const target of deletionTargets) {
      if (pathIsInside(canonDir, target) || pathIsInside(resolvedDir, target)) {
        return { dataDir: dir, target };
      }
    }
  }
  return null;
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

export function windowsUninstallInvocation(validatedRoot, removalPlan) {
  const join = validatedRoot.includes('\\') ? path.win32.join : path.join;
  const quote = (p) => `"${String(p).replace(/"/g, '')}"`;
  const cmds = ['ping -n 2 127.0.0.1 >nul'];
  for (const f of removalPlan.removeFiles) cmds.push(`del /f /q ${quote(f)} 2>nul`);
  for (const d of removalPlan.removeVersionDirs) cmds.push(`rmdir /s /q ${quote(d)} 2>nul`);
  if (removalPlan.removeBinDir) cmds.push(`rmdir ${quote(join(validatedRoot, 'bin'))} 2>nul`);
  if (removalPlan.removeVersionsDir) cmds.push(`rmdir ${quote(join(validatedRoot, 'versions'))} 2>nul`);
  if (removalPlan.removeRootDir) cmds.push(`rmdir ${quote(validatedRoot)} 2>nul`);
  return {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmds.join(' & ')}"`],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  };
}

export async function inspectUpdateRestartState({
  dataDir,
  env = process.env,
  platform = process.platform,
  isStandalone = Boolean(standalone),
  root = installRoot,
  packageDir,
  systemdDirs,
  launchdDirs,
  probeOptions,
  findOwnedFn = findOwnedGateProcesses,
} = {}) {
  const defaultDir = path.resolve(defaultDataDir({ HOME: env.HOME, USERPROFILE: env.USERPROFILE }));
  const targetDir = path.resolve(dataDir || defaultDataDir(env));
  const ownedRoot = isStandalone ? root : packageDir;

  // Map canonical dataDir -> { dataDir, probed, autostart } for every running/active instance found
  const byDir = new Map();
  let unknownRunning = false;

  const inspectDir = async (dir) => {
    const resolved = path.resolve(dir);
    const canon = canonicalPath(resolved);
    if (byDir.has(canon)) return byDir.get(canon);
    const probed = await probeRunningState(resolved, { platform, env, ...probeOptions });
    const autostart = await getAutostartStatus(resolved, { platform, env, systemdDirs, launchdDirs });
    const entry = { dataDir: resolved, probed, autostart };
    byDir.set(canon, entry);
    return entry;
  };

  // 1) Always check the target data directory (GATE_DATA_DIR or ~/.gate).
  const targetEntry = await inspectDir(targetDir);

  // 2) Check any Gate-managed autostart services owned by this installation.
  const allManaged = await listManagedServices({ platform, env, systemdDirs, launchdDirs });
  const ownedManaged = allManaged.filter((svc) =>
    serviceBelongsToInstall(svc, {
      isStandalone,
      root: root || '',
      binDir: env.GATE_BIN_DIR || '',
      npmPrefix: !isStandalone ? packageDir : null,
      resolvedData: targetDir,
    }),
  );
  for (const svc of ownedManaged) {
    if (svc.dataDir) await inspectDir(svc.dataDir);
  }

  // 3) Scan live Gate processes belonging strictly to this installation (catches custom -d without GATE_DATA_DIR).
  const scan = await findOwnedFn({ ownedRoot, platform, env });
  const scanUncertain = !scan?.ok;
  for (const proc of scan?.processes || []) {
    if (proc.dataDir) {
      const entry = await inspectDir(proc.dataDir);
      // Even if standalone-running.json wasn't written/readable yet, a live owned server process means Gate is running there.
      if (entry.probed.state === 'stopped') {
        entry.liveProcessFound = true;
      }
    } else {
      unknownRunning = true;
    }
  }

  const activeEntries = [...byDir.values()].filter((entry) =>
    entry.probed.state !== 'stopped'
    || entry.liveProcessFound
    || (entry.autostart?.state === 'external' && entry.autostart.active),
  );

  if (activeEntries.length === 0) {
    if (unknownRunning || scanUncertain) {
      return { kind: 'restart-generic' };
    }
    return {
      kind: 'not-running',
      dataDir: canonicalPath(targetDir) === canonicalPath(defaultDir) ? null : targetDir,
    };
  }

  if (unknownRunning || activeEntries.length > 1) {
    return { kind: 'restart-generic' };
  }

  const only = activeEntries[0];
  if (only.autostart?.state === 'external') {
    return { kind: 'external-service', service: only.autostart.service };
  }
  if (only.probed.state !== 'running') {
    return { kind: 'restart-generic' };
  }

  const info = only.probed.info;
  // Legacy 1.10.8 records with 127.0.0.1 / ::1 have unknown host (could be 0.0.0.0 or 127.0.0.1):
  // never guess a bare start command that could drop -h 127.0.0.1.
  if (!info.host) {
    return { kind: 'restart-generic' };
  }

  const isDefaultDir = canonicalPath(only.dataDir) === canonicalPath(defaultDir);
  const envOverridesPort = Boolean(env.PORT && String(env.PORT) !== String(info.port));
  const envOverridesHost = Boolean(env.HOST && env.HOST !== info.host);

  if (isDefaultDir && info.port === 3030 && info.host === '0.0.0.0' && !envOverridesPort && !envOverridesHost && !targetEntry.liveProcessFound) {
    return { kind: 'restart-default' };
  }

  return {
    kind: 'restart-explicit',
    dataDir: isDefaultDir ? null : only.dataDir,
    port: info.port,
    host: info.host,
  };
}

export async function uninstallGate({
  dataDir,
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
  probeOptions,
  runCmd = execFileAsync,
  spawnCmd = spawn,
} = {}) {
  const resolvedData = path.resolve(dataDir || defaultDataDir(env));
  const home = env.HOME || env.USERPROFILE || '';
  const resolvedBinDir = binDir || env.GATE_BIN_DIR || (home ? path.join(home, '.local', 'bin') : '');

  let npmPrefix = npmPrefixOverride ?? null;
  if (!isStandalone && npmPrefix === null) {
    try { npmPrefix = installPrefix(); } catch { /* Source checkout. */ }
  }

  // Validate standalone root and plan exact removal BEFORE stopping or mutating anything.
  let validatedRoot = null;
  let removalPlan = null;
  if (isStandalone) {
    const check = validateStandaloneInstallRoot(root, { manifestPath, env });
    if (!check.ok) throw new Error(check.reason);
    validatedRoot = check.resolvedRoot;
    removalPlan = planStandaloneRemoval(validatedRoot);
  }

  // Find every Gate-managed autostart service pointing strictly at this installation.
  const allManaged = await listManagedServices({ platform, env, systemdDirs, launchdDirs });
  const ownedServices = allManaged.filter((svc) =>
    serviceBelongsToInstall(svc, { isStandalone, root: validatedRoot || root, binDir: resolvedBinDir, npmPrefix, resolvedData }),
  );

  // Pre-flight guard: abort BEFORE stopping any service if ANY protected dataDir overlaps a deletion target!
  const dirsToStop = [...new Set([resolvedData, ...ownedServices.map((s) => path.resolve(s.dataDir))])];
  if (isStandalone && validatedRoot && removalPlan) {
    const overlap = findOverlappingDeletionTarget(dirsToStop, removalPlan, validatedRoot);
    if (overlap) {
      throw new Error(`Refusing to uninstall: data directory ${overlap.dataDir} is inside ${overlap.target}, which would be deleted. Move your data directory outside the Gate install directory first.`);
    }
  }

  // Stop every running instance owned by this installation before deleting any files.
  for (const dir of dirsToStop) {
    const stopRes = await stopFn(dir, { env, platform, probeOptions });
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
  const ownConflict = allManaged.some((svc) => path.resolve(svc.dataDir) === resolvedData && !ownedServices.includes(svc));
  if (!ownConflict) {
    await disableAutostart(resolvedData, { platform, env, persistPreference: false });
  }

  let manualNote = null;
  let keptProgramFiles = [];
  if (isStandalone && validatedRoot && removalPlan) {
    if (platform === 'win32') {
      const escapedRoot = validatedRoot.replace(/'/g, "''");
      try {
        await runCmd('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $n=($p -split ';' | Where-Object { $_ -and $_ -ne '${escapedRoot}' }) -join ';'; [Environment]::SetEnvironmentVariable('Path',$n,'User') }`,
        ], { env, timeout: 10_000 });
      } catch { /* Best effort Path cleanup. */ }
      const inv = windowsUninstallInvocation(validatedRoot, removalPlan);
      const child = spawnCmd(inv.command, inv.args, inv.options);
      child?.unref?.();
      keptProgramFiles = removalPlan.kept;
    } else {
      const launcherLink = path.join(resolvedBinDir, 'gate');
      const expectedTarget = path.join(validatedRoot, 'gate');
      try {
        if (lstatSync(launcherLink).isSymbolicLink() && path.resolve(resolvedBinDir, readlinkSync(launcherLink)) === path.resolve(expectedTarget)) {
          unlinkSync(launcherLink);
        }
      } catch { /* Missing or not owned by Gate. */ }
      keptProgramFiles = executeStandaloneRemoval(validatedRoot, removalPlan);
    }
  } else if (npmPrefix) {
    const inv = npmUninstallInvocation({ platform, execPath, npmPrefix });
    await runCmd(inv.command, inv.args, { env, timeout: 60_000 });
  } else {
    manualNote = 'Stopped Gate and removed autostart. Remove your source checkout directory manually to finish uninstalling.';
  }

  // Always preserve user data directory; uninstall only removes Gate program files and autostart.
  return {
    dataDir: resolvedData,
    externalService: external?.name || null,
    removedServices,
    keptProgramFiles,
    manualNote,
  };
}
