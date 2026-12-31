// Centralized user-facing CLI text matching confirmed spec v4 (SPEC-newuser.md & pub/term.js).

export const HELP_TEXT = `
Usage: gate [options]
       gate <command> [options]

Commands:
  stop                    Stop Gate for this data directory
  status                  Show running state, URL, and autostart status
  autostart [on|off]      Show, enable, or disable starting Gate at boot/login
  update                  Install the latest Gate release from GitHub
  uninstall               Stop Gate, remove autostart, and delete Gate program files

Options:
  -p, --port <port>        Port to listen on (default: 3030)
  -h, --host <host>        Address to listen on (default: 0.0.0.0, use 127.0.0.1 for this computer only)
  -d, --data-dir <path>    Data directory for database (default: ~/.gate)
  -f, --foreground         Run in the foreground instead of the background
  -v, --version            Show the installed version
      --help               Show this help message
`.trimStart();

const OPEN = 'Open this link to sign in:';
const KEEP_ONE = 'Keep it private. Anyone with it can control your servers.';
const KEEP_TWO = 'Keep these links private. Anyone with one can control your servers.';

export function supportsColor({ stdoutIsTTY = Boolean(process.stdout.isTTY), env = process.env } = {}) {
  if (!stdoutIsTTY) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return true;
}

function styleLink(url, color) {
  return color ? `\x1b[34;4m${url}\x1b[0m` : url;
}

function styleDim(text, color) {
  return color ? `\x1b[2m${text}\x1b[0m` : text;
}

function twoColumns(rows, color) {
  return rows.map(([cmd, desc]) => `  ${cmd.padEnd(20)} ${styleDim(desc, color)}`).join('\n');
}

function whenPhrase(scope) {
  return scope === 'login' ? 'when you log in to this computer' : 'with this computer';
}

function commandJoiner(platform = process.platform) {
  return platform === 'win32' ? '; ' : ' && ';
}

export function formatLoginLink(baseUrl, token) {
  return `${baseUrl}/#token=${encodeURIComponent(token)}`;
}

export function formatLinkBlock(presentation, { color = supportsColor(), platform = process.platform } = {}) {
  const link = (url) => styleLink(url, color);
  const joiner = commandJoiner(platform);
  const sections = [];

  if (presentation.mode === 'ssh-far') {
    sections.push('This machine is remote. On your own computer:');
    sections.push(`1. Run this and leave it open\n  ${presentation.sshCommand}`);
    sections.push(`2. Open this link:\n${link(presentation.primaryLink)}`);
    sections.push(KEEP_ONE);
    return sections.join('\n\n');
  }

  if (presentation.mode === 'specific-public') {
    sections.push(`Open this address to sign in with your access token:\n${link(presentation.primaryLink)}`);
    return sections.join('\n\n');
  }

  if (presentation.mode === 'local-both' && presentation.secondaryLink) {
    sections.push(`${OPEN}\n${link(presentation.primaryLink)}`);
    sections.push(`On your phone or another computer in this network:\n${link(presentation.secondaryLink)}`);
    sections.push(KEEP_TWO);
    return sections.join('\n\n');
  }

  sections.push(`${OPEN}\n${link(presentation.primaryLink)}`);
  sections.push(KEEP_ONE);

  if (presentation.loopbackOnly) {
    sections.push(`Only this computer can open Gate. To allow other devices:\n  gate stop${joiner}gate -h 0.0.0.0`);
  }

  return sections.join('\n\n');
}

function formatRunningFooter(autostart, color) {
  if (!autostart) {
    return ['Gate runs in the background.', twoColumns([['gate stop', 'stop Gate']], color)].join('\n');
  }
  switch (autostart.state) {
    case 'enabled':
      return [
        `Gate runs in the background and starts ${whenPhrase(autostart.scope)}.`,
        twoColumns([
          ['gate stop', 'stop Gate'],
          ['gate autostart off', 'turn off autostart'],
        ], color),
      ].join('\n');
    case 'disabled':
      return [
        'Gate runs in the background.',
        twoColumns([
          ['gate stop', 'stop Gate'],
          ['gate autostart on', 'turn on autostart'],
        ], color),
      ].join('\n');
    case 'external':
      return `Gate runs in the background. ${autostart.service} starts it.`;
    case 'unsupported':
      return [
        'Gate runs in the background.',
        "It can't start with this computer. After a restart, run gate again.",
        twoColumns([['gate stop', 'stop Gate']], color),
      ].join('\n');
    default:
      return [
        'Gate runs in the background.',
        twoColumns([['gate stop', 'stop Gate']], color),
      ].join('\n');
  }
}

export function formatStarted({ presentation, loginLink, autostart, color = supportsColor(), platform = process.platform }) {
  const linkSection = presentation
    ? formatLinkBlock(presentation, { color, platform })
    : `${OPEN}\n${styleLink(loginLink, color)}\n\n${KEEP_ONE}`;
  return `${linkSection}\n\n${formatRunningFooter(autostart, color)}`;
}

export function formatAlreadyRunningTty({ presentation, loginLink, color = supportsColor(), platform = process.platform }) {
  const linkSection = presentation
    ? formatLinkBlock(presentation, { color, platform })
    : `${OPEN}\n${styleLink(loginLink, color)}\n\n${KEEP_ONE}`;
  return `${linkSection}\n\nGate is already running.`;
}

export function formatAlreadyRunningNoToken(url) {
  return [
    `Gate is already running on ${url}.`,
    'Could not verify a sign-in token for this running instance (it may have been started with a different GATE_TOKEN).',
    `Open ${url} and sign in with that token, or restart Gate.`,
  ].join('\n');
}

export function formatAlreadyRunningPlain(url) {
  return `Gate is already running on ${url}`;
}

export function formatAlreadyRunningConflict({ runningUrl, runningHost, runningPort, dataDir, requestedPort, requestedHost }) {
  const lines = [`Gate is already running on ${runningUrl} (data directory: ${dataDir}).`];
  if (requestedPort !== undefined && Number(requestedPort) !== runningPort) {
    lines.push(`To use port ${requestedPort}, stop it first ('gate stop') or use another data directory ('gate -p ${requestedPort} -d <dir>').`);
  } else if (requestedHost && runningHost && requestedHost !== runningHost) {
    lines.push(`To bind to ${requestedHost} instead of ${runningHost}, stop it first ('gate stop') or use another data directory ('gate -h ${requestedHost} -d <dir>').`);
  } else {
    lines.push("Stop it first ('gate stop') or pass '-d <dir>' to use another data directory.");
  }
  return lines.join('\n');
}

export function formatExternalManagedConflict({ service, active, dataDir }) {
  const state = active ? ' and currently running' : '';
  return [
    `Gate for ${dataDir} is already managed by ${service}${state}.`,
    "Manage it through that service, or pass '-d <dir>' to run a separate Gate with its own data directory.",
  ].join('\n');
}

export function formatUnresponsiveGate({ pid, dataDir }) {
  return [
    `Gate (PID ${pid}) for ${dataDir} is still running but not responding.`,
    `Wait for it to finish, resume it if paused, or stop PID ${pid} manually before retrying.`,
  ].join('\n');
}

export function formatDataDirInUse({ pid, dataDir }) {
  return [
    `Another Gate process (PID ${pid}) is already using data directory ${dataDir}.`,
    `Stop PID ${pid} manually first, or pass '-d <dir>' to run a separate Gate with its own data directory.`,
  ].join('\n');
}

export function formatPortInUse(port) {
  const next = Number(port) < 65535 ? Number(port) + 1 : 3031;
  return [
    `Port ${port} is already in use by another program.`,
    'Choose another port:',
    `  gate -p ${next}`,
  ].join('\n');
}

export function formatStartFailed({ reason, logFile }) {
  const lines = ['Gate did not start.'];
  if (reason) lines.push(reason);
  if (logFile) lines.push(`Details: ${logFile}`);
  return lines.join('\n');
}

export function formatStopped(stopped, { autostart, color = supportsColor() } = {}) {
  if (!stopped) return 'Gate is not running.';
  if (autostart?.state === 'enabled') {
    return [
      `Gate stopped. It starts again ${whenPhrase(autostart.scope)}.`,
      twoColumns([
        ['gate', 'start it now'],
        ['gate autostart off', 'turn off autostart'],
      ], color),
    ].join('\n');
  }
  return 'Gate stopped.';
}

export function formatStopFailed(reason) {
  return `Could not stop Gate: ${reason}`;
}

export function quoteShellArg(arg, platform = process.platform) {
  const s = String(arg);
  if (platform === 'win32') {
    if (/^[a-zA-Z0-9_.:/\\@%+=,-]+$/.test(s)) return s;
    return `'${s.replace(/'/g, "''")}'`;
  }
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export const RESTART_GENERIC_HINT = 'Restart Gate with the same options or service you used to start it.';

export function formatPostUpdateNextStep(restart, { cmd = 'gate', platform = process.platform, env = process.env } = {}) {
  const joiner = commandJoiner(platform);
  if (!restart || restart.kind === 'restart-generic') {
    return RESTART_GENERIC_HINT;
  }
  if (restart.kind === 'external-service') {
    return `Gate is managed by ${restart.service}. Restart it through that service to use the new version.`;
  }
  if (restart.kind === 'not-running') {
    const startCmd = restart.dataDir
      ? `${cmd} -d ${quoteShellArg(restart.dataDir, platform)}`
      : cmd;
    return `Start it with:\n  ${startCmd}`;
  }
  if (restart.kind === 'restart-default') {
    return `Restart it with:\n  ${cmd} stop${joiner}${cmd}`;
  }
  if (restart.kind === 'restart-explicit') {
    const stopParts = [cmd, 'stop'];
    const startParts = [cmd];
    const port = Number(restart.port);
    const host = restart.host;
    const needPort = (Number.isInteger(port) && port !== 3030)
      || (env?.PORT && String(env.PORT) !== String(port));
    const needHost = (host && host !== '0.0.0.0')
      || (env?.HOST && env.HOST !== host);
    if (needPort && Number.isInteger(port)) {
      startParts.push('-p', String(port));
    }
    if (needHost && host) {
      startParts.push('-h', quoteShellArg(host, platform));
    }
    if (restart.dataDir) {
      const quotedDir = quoteShellArg(restart.dataDir, platform);
      stopParts.push('-d', quotedDir);
      startParts.push('-d', quotedDir);
    }
    return `Restart it with:\n  ${stopParts.join(' ')}${joiner}${startParts.join(' ')}`;
  }
  return RESTART_GENERIC_HINT;
}

export function formatUpdated(version, { platform = process.platform, cmd = 'gate', restart, env = process.env } = {}) {
  const next = formatPostUpdateNextStep(restart, { cmd, platform, env });
  return `Updated to Gate ${version}\n\n${next}`;
}

export function formatInstallOutcome({ status, version, cmd = 'gate', restart, platform = process.platform, env = process.env }) {
  if (status === 'updated') {
    return formatUpdated(version, { platform, cmd, restart, env });
  }
  const header = status === 'already'
    ? `Gate ${version} is already installed.`
    : `Installed Gate ${version}`;
  if (status === 'already' && restart && restart.kind !== 'not-running') {
    if (restart.kind === 'external-service') {
      return `${header}\n\nGate is already running (managed by ${restart.service}).`;
    }
    return `${header}\n\nGate is already running.`;
  }
  const startCmd = restart?.dataDir
    ? `${cmd} -d ${quoteShellArg(restart.dataDir, platform)}`
    : cmd;
  return `${header}\n\nStart it with:\n  ${startCmd}`;
}

export function formatAutostartLine(info) {
  switch (info.state) {
    case 'enabled':
      if (info.scope === 'boot') return "Start at boot: enabled (systemd user service; run 'gate autostart off' to disable).";
      if (info.detail) return `Start at login: enabled (${info.detail}; run 'gate autostart off' to disable).`;
      return "Start at login: enabled (starts when you sign in; run 'gate autostart off' to disable).";
    case 'disabled':
      return "Start at login: disabled (run 'gate autostart on' to enable).";
    case 'external':
      return `Start at boot/login: already managed by ${info.service} (not modified).`;
    case 'unsupported':
      return info.reason
        ? `Start at login: not available (${info.reason}).`
        : 'Start at login: not available on this system.';
    default:
      return 'Start at login: not configured.';
  }
}

export function formatStatus({ state, url, pid, externalRunning, dataDir, autostart }) {
  let stateLine = 'Gate is not running.';
  if (state === 'running') {
    stateLine = `Gate is running on ${url}`;
  } else if (state === 'unresponsive') {
    stateLine = formatUnresponsiveGate({ pid, dataDir });
  } else if (state === 'holder') {
    stateLine = `Gate is running (PID ${pid}, unmanaged). Stop PID ${pid} manually to restart or uninstall.`;
  } else if (externalRunning) {
    stateLine = `Gate is running (managed by ${externalRunning}).`;
  }
  return [
    stateLine,
    `Data directory: ${dataDir}`,
    formatAutostartLine(autostart),
  ].join('\n');
}

export function formatAutostartUpdated({ enabled, info, scope, stillRunning, color = supportsColor() }) {
  if (enabled) {
    if (info.state === 'external') {
      return `Gate is already managed by ${info.service}. No duplicate service was created.`;
    }
    if (info.state === 'unsupported') {
      return "Gate can't start with this computer. After a restart, run gate again.";
    }
    return [
      `Gate starts ${whenPhrase(info.scope)}.`,
      twoColumns([['gate autostart off', 'turn it off']], color),
    ].join('\n');
  }
  if (info?.state === 'external') {
    return `Gate's own autostart is off. External service ${info.service} was not modified.`;
  }
  const phrase = whenPhrase(scope);
  if (stillRunning) {
    return [
      `Gate no longer starts ${phrase}.`,
      'It is still running now.',
      twoColumns([
        ['gate autostart on', 'turn it back on'],
        ['gate stop', 'stop Gate'],
      ], color),
    ].join('\n');
  }
  return [
    `Gate no longer starts ${phrase}.`,
    twoColumns([['gate autostart on', 'turn it back on']], color),
  ].join('\n');
}

export function formatUninstallResult({ dataDir, externalService, removedServices = [], keptProgramFiles = [], manualNote }) {
  const lines = [];
  if (manualNote) lines.push(manualNote);
  else lines.push('Gate has been uninstalled.');
  if (removedServices.length > 0) {
    lines.push(`Removed autostart services: ${removedServices.join(', ')}`);
  }
  if (keptProgramFiles.length > 0) {
    lines.push(`Kept non-Gate files in the install directory: ${keptProgramFiles.join(', ')}`);
  }
  lines.push(`Your data in ${dataDir} was kept.`);
  if (externalService) {
    lines.push(`Note: an external service (${externalService}) was left untouched.`);
  }
  return lines.join('\n');
}
