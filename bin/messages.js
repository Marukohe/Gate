// Centralized user-facing CLI text (easy to swap once @Ink finalizes copy).

export const HELP_TEXT = `
Usage: gate [options]
       gate <command> [options]

Commands:
  stop                    Stop Gate for this data directory
  status                  Show running state, URL, and autostart status
  autostart [on|off]      Show, enable, or disable starting Gate at boot/login
  update                  Install the latest Gate release from GitHub
  uninstall [--purge]     Stop Gate, remove autostart, and delete Gate files

Options:
  -p, --port <port>        Port to listen on (default: 3030)
  -h, --host <host>        Host to bind to (default: 0.0.0.0)
  -d, --data-dir <path>    Data directory for database (default: ~/.gate)
  -f, --foreground         Run in the foreground instead of the background
  -v, --version            Show the installed version
      --help               Show this help message
`.trimStart();

export function formatLoginLink(baseUrl, token) {
  return `${baseUrl}/#token=${encodeURIComponent(token)}`;
}

export function formatStarted({ loginLink, autostartNote }) {
  const lines = [
    'Gate is running in the background.',
    'Open to sign in:',
    `  ${loginLink}`,
    'Keep this link private — anyone with it can access your servers.',
  ];
  if (autostartNote) lines.push(autostartNote);
  lines.push("Run 'gate stop' to stop it.");
  return lines.join('\n');
}

export function formatAlreadyRunningTty({ loginLink }) {
  return [
    'Gate is already running.',
    'Open to sign in:',
    `  ${loginLink}`,
    'Keep this link private — anyone with it can access your servers.',
  ].join('\n');
}

export function formatAlreadyRunningPlain(url) {
  return `Gate is already running on ${url}`;
}

export function formatAlreadyRunningConflict({ runningUrl, dataDir, requestedPort }) {
  return [
    `Gate is already running on ${runningUrl} (data directory: ${dataDir}).`,
    `To use port ${requestedPort}, stop it first ('gate stop') or use another data directory ('gate -p ${requestedPort} -d <dir>').`,
  ].join('\n');
}

export function formatPortInUse(port) {
  const next = Number(port) < 65535 ? Number(port) + 1 : 3031;
  return [
    `Port ${port} is already in use.`,
    `Run 'gate -p ${next}' to use another port.`,
  ].join('\n');
}

export function formatStartFailed({ reason, logFile }) {
  const lines = ['Gate failed to start.'];
  if (reason) lines.push(reason);
  if (logFile) lines.push(`Log file: ${logFile}`);
  return lines.join('\n');
}

export function formatStopped(stopped) {
  return stopped ? 'Gate stopped.' : 'Gate is not running.';
}

export function formatStopFailed(reason) {
  return `Could not stop Gate: ${reason}`;
}

export function formatAutostartLine(info) {
  switch (info.state) {
    case 'enabled':
      if (info.scope === 'boot') return 'Start at boot: enabled (systemd user service; run \'gate autostart off\' to disable).';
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

export function formatStatus({ running, url, dataDir, autostart }) {
  const lines = [
    running ? `Gate is running on ${url}` : 'Gate is not running.',
    `Data directory: ${dataDir}`,
    formatAutostartLine(autostart),
  ];
  return lines.join('\n');
}

export function formatAutostartUpdated({ enabled, info, stillRunning }) {
  if (enabled) {
    if (info.state === 'external') {
      return `Gate is already managed by ${info.service}. No duplicate service was created.`;
    }
    if (info.state === 'unsupported') {
      return `Could not enable autostart: ${info.reason || 'unsupported system'}.`;
    }
    return formatAutostartLine(info);
  }
  const lines = ['Start at boot/login disabled.'];
  if (stillRunning) lines.push("Gate is still running; run 'gate stop' to stop it now.");
  return lines.join('\n');
}

export function formatUninstallResult({ dataDir, purged, externalService, manualNote }) {
  const lines = [];
  if (manualNote) lines.push(manualNote);
  else lines.push('Gate has been uninstalled.');
  if (purged) {
    lines.push(`Removed data directory: ${dataDir}`);
  } else {
    lines.push(`Your data in ${dataDir} was kept. Remove it manually or pass '--purge' to delete it.`);
  }
  if (externalService) {
    lines.push(`Note: an external service (${externalService}) was left untouched.`);
  }
  return lines.join('\n');
}
