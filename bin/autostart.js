import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installRoot, standalone } from './standalone.js';

const execFileAsync = promisify(execFile);
const MANAGED_MARKER = 'Managed by Gate CLI';
const packageDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function defaultHome(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir();
}

export function defaultDataDir(env = process.env) {
  return path.resolve(env.GATE_DATA_DIR || path.join(defaultHome(env), '.gate'));
}

function dataDirTag(dataDir, env = process.env) {
  const resolved = path.resolve(dataDir);
  const def = path.resolve(path.join(defaultHome(env), '.gate'));
  if (resolved === def) return '';
  return createHash('sha256').update(resolved).digest('hex').slice(0, 8);
}

export function serviceIdentifiers(dataDir, platform = process.platform, env = process.env) {
  const tag = dataDirTag(dataDir, env);
  const suffix = tag ? `-${tag}` : '';
  const dotSuffix = tag ? `.${tag}` : '';
  const home = defaultHome(env);
  if (platform === 'linux') {
    const unitName = `gate${suffix}.service`;
    const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
    return {
      kind: 'systemd',
      name: unitName,
      file: path.join(configHome, 'systemd', 'user', unitName),
    };
  }
  if (platform === 'darwin') {
    const label = `com.marukohe.gate${dotSuffix}`;
    return {
      kind: 'launchd',
      name: label,
      file: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    };
  }
  if (platform === 'win32') {
    const valueName = `Gate${suffix}`;
    return {
      kind: 'windows-run',
      name: valueName,
      file: path.join(path.resolve(dataDir), `autostart${suffix}.vbs`),
    };
  }
  return { kind: 'unsupported', name: '', file: '' };
}

export function cliStatePath(dataDir) {
  return path.join(path.resolve(dataDir), 'cli-state.json');
}

export function readCliState(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(cliStatePath(dataDir), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* Missing or unreadable state defaults to empty. */ }
  return {};
}

export function writeCliState(dataDir, patch) {
  const resolved = path.resolve(dataDir);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const next = { ...readCliState(resolved), ...patch };
  // Never store tokens or secrets in cli-state.json.
  delete next.token;
  writeFileSync(cliStatePath(resolved), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(cliStatePath(resolved), 0o600); } catch { /* Windows ignores chmod. */ }
  return next;
}

export function launchCommand({ port, host, dataDir, platform = process.platform, isStandalone = Boolean(standalone), root = installRoot, execPath = process.execPath, gateEntry = path.join(packageDir, 'bin', 'gate.js') }) {
  const args = ['--foreground', '-p', String(port), '-h', String(host), '-d', path.resolve(dataDir)];
  if (isStandalone) {
    if (platform === 'win32') {
      return { command: path.join(root, 'gate.cmd'), args };
    }
    const launcher = path.join(root, 'gate');
    if (existsSync(launcher)) {
      return { command: launcher, args };
    }
  }
  return { command: execPath, args: [gateEntry, ...args] };
}

function systemdQuote(arg) {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return '"' + String(arg).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderSystemdUnit({ command, args, dataDir, unitName }) {
  const logFile = path.join(path.resolve(dataDir), 'gate.log');
  const execLine = [command, ...args].map(systemdQuote).join(' ');
  return [
    `# ${MANAGED_MARKER}`,
    '[Unit]',
    'Description=Gate server',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'UMask=0077',
    `Environment="GATE_MANAGED_SERVICE=systemd:${unitName}"`,
    `ExecStart=${execLine}`,
    'Restart=on-failure',
    'RestartSec=3',
    `StandardOutput=append:${logFile}`,
    `StandardError=append:${logFile}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderLaunchdPlist({ label, command, args, dataDir }) {
  const logFile = path.join(path.resolve(dataDir), 'gate.log');
  const programArgs = [command, ...args]
    .map((item) => `    <string>${xmlEscape(item)}</string>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- ${MANAGED_MARKER} -->`,
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    programArgs,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>GATE_MANAGED_SERVICE</key>',
    `    <string>${xmlEscape(`launchd:${label}`)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderWindowsVbs({ command, args, dataDir }) {
  const logFile = path.join(path.resolve(dataDir), 'gate.log');
  const quoteCmd = (item) => '"' + String(item).replace(/"/g, '""') + '"';
  const fullCmd = `cmd.exe /c ""${String(command).replace(/"/g, '""')}" ${args.map(quoteCmd).join(' ')} >> "${logFile.replace(/"/g, '""')}" 2>&1"`;
  const vbsString = fullCmd.replace(/"/g, '""');
  return [
    `' ${MANAGED_MARKER}`,
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "${vbsString}", 0, False`,
    '',
  ].join('\r\n');
}

function expandHome(raw, home) {
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  if (raw.startsWith('%h/')) return path.join(home, raw.slice(3));
  return raw;
}

function parseSystemdGateDataDir(content, home) {
  if (/GATE_ACCOUNT\s*=\s*1\b/.test(content) || /GATE_SOCKET\s*=/.test(content)) return null;
  const execMatches = [...content.matchAll(/^\s*ExecStart\s*=\s*(.+)$/gm)].map((m) => m[1].trim());
  if (!execMatches.length) return null;
  const execText = execMatches.join(' ');
  const looksLikeGate = /(?:^|[\s/"'])(?:gate(?:\.js)?|server\/dist\/index\.js)(?:$|[\s"'])/i.test(execText)
    || /\/gate\/(?:bin\/gate\.js|server\/dist\/index\.js)/i.test(execText);
  if (!looksLikeGate) return null;

  const envMatch = content.match(/GATE_DATA_DIR=([^\s"']+)/);
  if (envMatch) return path.resolve(expandHome(envMatch[1], home));
  const flagMatch = execText.match(/(?:^|\s)(?:-d|--data-dir)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const flagVal = flagMatch?.[1] || flagMatch?.[2] || flagMatch?.[3];
  if (flagVal) return path.resolve(expandHome(flagVal, home));
  return path.resolve(path.join(home, '.gate'));
}

function parseLaunchdGateDataDir(content, home) {
  if (content.includes('GATE_ACCOUNT') || content.includes('GATE_SOCKET')) return null;
  const looksLikeGate = /(?:gate\.js|\/gate<|server\/dist\/index\.js|gate-runtime)/i.test(content);
  if (!looksLikeGate) return null;

  const envMatch = content.match(/<key>GATE_DATA_DIR<\/key>\s*<string>([^<]+)<\/string>/);
  if (envMatch) return path.resolve(expandHome(envMatch[1].trim(), home));
  const flagMatch = content.match(/<string>(?:-d|--data-dir)<\/string>\s*<string>([^<]+)<\/string>/);
  if (flagMatch) return path.resolve(expandHome(flagMatch[1].trim(), home));
  return path.resolve(path.join(home, '.gate'));
}

export function detectExternalService(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = defaultHome(env);
  const targetDir = path.resolve(dataDir);
  const own = serviceIdentifiers(targetDir, platform, env);

  if (platform === 'linux') {
    const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const dirs = options.systemdDirs ?? [
      path.join(configHome, 'systemd', 'user'),
      '/etc/systemd/user',
      '/etc/systemd/system',
    ];
    for (const dir of dirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        if (!entry.endsWith('.service')) continue;
        const full = path.join(dir, entry);
        if (path.resolve(full) === path.resolve(own.file)) continue;
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (content.includes(MANAGED_MARKER)) continue;
        const detected = parseSystemdGateDataDir(content, home);
        if (detected && path.resolve(detected) === targetDir) {
          return { name: entry, file: full, kind: 'systemd' };
        }
      }
    }
  } else if (platform === 'darwin') {
    const dirs = options.launchdDirs ?? [
      path.join(home, 'Library', 'LaunchAgents'),
      '/Library/LaunchAgents',
    ];
    for (const dir of dirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        if (!entry.endsWith('.plist')) continue;
        if (entry.startsWith('com.marukohe.gate.account.')) continue;
        const full = path.join(dir, entry);
        if (path.resolve(full) === path.resolve(own.file)) continue;
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (content.includes(MANAGED_MARKER)) continue;
        const detected = parseLaunchdGateDataDir(content, home);
        if (detected && path.resolve(detected) === targetDir) {
          return { name: entry, file: full, kind: 'launchd' };
        }
      }
    }
  }
  return null;
}

async function runCmd(cmd, args, env = process.env, timeout = 10_000) {
  return execFileAsync(cmd, args, { env, timeout });
}

async function hasSystemdUserSession(env = process.env) {
  try {
    await runCmd('systemctl', ['--user', 'show-environment'], env, 5_000);
    return { ok: true };
  } catch (error) {
    const msg = (error.stderr || error.message || '').trim().split('\n')[0];
    return { ok: false, reason: error.code === 'ENOENT' ? 'systemctl not found' : (msg || 'systemd user session unavailable') };
  }
}

async function isLinuxLingerEnabled(env = process.env) {
  const user = env.USER || env.LOGNAME || '';
  if (user && existsSync(path.join('/var/lib/systemd/linger', user))) {
    // Allow loginctl override in tests when PATH has a fake loginctl.
    try {
      const { stdout } = await runCmd('loginctl', ['show-user', user, '-p', 'Linger'], env, 3_000);
      if (/Linger=no/i.test(stdout)) return false;
      if (/Linger=yes/i.test(stdout)) return true;
    } catch { return true; }
    return true;
  }
  if (!user) return false;
  try {
    const { stdout } = await runCmd('loginctl', ['show-user', user, '-p', 'Linger'], env, 3_000);
    return /Linger=yes/i.test(stdout);
  } catch {
    return false;
  }
}

export async function getAutostartStatus(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolved = path.resolve(dataDir);
  const external = detectExternalService(resolved, options);
  if (external) return { state: 'external', service: external.name, kind: external.kind };

  const id = serviceIdentifiers(resolved, platform, env);
  const state = readCliState(resolved);
  if (id.kind === 'unsupported') return { state: 'unsupported', reason: `platform ${platform}` };

  if (id.kind === 'systemd') {
    if (existsSync(id.file)) {
      const linger = await isLinuxLingerEnabled(env);
      const scope = linger ? 'boot' : 'login';
      const detail = linger
        ? 'systemd user service'
        : "starts when you sign in; run 'loginctl enable-linger' to start at boot without signing in";
      return { state: 'enabled', kind: 'systemd', name: id.name, file: id.file, scope, detail };
    }
    if (state.autostart === 'disabled') return { state: 'disabled', kind: 'systemd', name: id.name };
    const probe = await hasSystemdUserSession(env);
    if (!probe.ok) return { state: 'unsupported', kind: 'systemd', reason: probe.reason };
    return { state: 'unconfigured', kind: 'systemd', name: id.name };
  }

  if (id.kind === 'launchd') {
    if (existsSync(id.file)) {
      return { state: 'enabled', kind: 'launchd', name: id.name, file: id.file, scope: 'login', detail: 'macOS LaunchAgent; starts when you sign in' };
    }
    if (state.autostart === 'disabled') return { state: 'disabled', kind: 'launchd', name: id.name };
    return { state: 'unconfigured', kind: 'launchd', name: id.name };
  }

  if (id.kind === 'windows-run') {
    if (existsSync(id.file)) {
      return { state: 'enabled', kind: 'windows-run', name: id.name, file: id.file, scope: 'login', detail: 'Windows sign-in entry; starts when you sign in' };
    }
    if (state.autostart === 'disabled') return { state: 'disabled', kind: 'windows-run', name: id.name };
    return { state: 'unconfigured', kind: 'windows-run', name: id.name };
  }

  return { state: 'unsupported' };
}

export async function enableAutostart({ dataDir, port, host, platform = process.platform, env = process.env, isStandalone, root, execPath, gateEntry, systemdDirs, launchdDirs }) {
  const resolved = path.resolve(dataDir);
  const external = detectExternalService(resolved, { platform, env, systemdDirs, launchdDirs });
  if (external) {
    return { state: 'external', service: external.name, kind: external.kind };
  }
  const id = serviceIdentifiers(resolved, platform, env);
  if (id.kind === 'unsupported') {
    return { state: 'unsupported', reason: `platform ${platform}` };
  }

  const cmdSpec = launchCommand({ port, host, dataDir: resolved, platform, isStandalone, root, execPath, gateEntry });
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const logFile = path.join(resolved, 'gate.log');
  if (!existsSync(logFile)) {
    writeFileSync(logFile, '', { mode: 0o600 });
  }

  if (id.kind === 'systemd') {
    const probe = await hasSystemdUserSession(env);
    if (!probe.ok) return { state: 'unsupported', kind: 'systemd', reason: probe.reason };
    mkdirSync(path.dirname(id.file), { recursive: true, mode: 0o700 });
    const content = renderSystemdUnit({ ...cmdSpec, dataDir: resolved, unitName: id.name });
    writeFileSync(id.file, content, { mode: 0o600 });
    await runCmd('systemctl', ['--user', 'daemon-reload'], env);
    await runCmd('systemctl', ['--user', 'enable', id.name], env);
    writeCliState(resolved, { autostart: 'enabled', port: String(port), host: String(host) });
    return getAutostartStatus(resolved, { platform, env, systemdDirs });
  }

  if (id.kind === 'launchd') {
    mkdirSync(path.dirname(id.file), { recursive: true, mode: 0o755 });
    const content = renderLaunchdPlist({ label: id.name, ...cmdSpec, dataDir: resolved });
    writeFileSync(id.file, content, { mode: 0o600 });
    writeCliState(resolved, { autostart: 'enabled', port: String(port), host: String(host) });
    return getAutostartStatus(resolved, { platform, env, launchdDirs });
  }

  if (id.kind === 'windows-run') {
    const vbs = renderWindowsVbs({ ...cmdSpec, dataDir: resolved });
    writeFileSync(id.file, vbs, { mode: 0o600 });
    const runValue = `wscript.exe //B //NoLogo "${id.file}"`;
    await runCmd('reg', [
      'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v', id.name, '/t', 'REG_SZ', '/d', runValue, '/f',
    ], env);
    writeCliState(resolved, { autostart: 'enabled', port: String(port), host: String(host) });
    return getAutostartStatus(resolved, { platform, env });
  }

  return { state: 'unsupported' };
}

export async function disableAutostart(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const persistPreference = options.persistPreference ?? true;
  const resolved = path.resolve(dataDir);
  const id = serviceIdentifiers(resolved, platform, env);

  if (id.kind === 'systemd') {
    if (existsSync(id.file)) {
      try { await runCmd('systemctl', ['--user', 'disable', id.name], env); } catch { /* Best effort if session gone. */ }
      rmSync(id.file, { force: true });
      try { await runCmd('systemctl', ['--user', 'daemon-reload'], env); } catch { /* Best effort. */ }
    }
  } else if (id.kind === 'launchd') {
    rmSync(id.file, { force: true });
  } else if (id.kind === 'windows-run') {
    try {
      await runCmd('reg', [
        'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
        '/v', id.name, '/f',
      ], env);
    } catch { /* Entry may already be absent. */ }
    rmSync(id.file, { force: true });
  }

  if (persistPreference) {
    writeCliState(resolved, { autostart: 'disabled' });
  }
  return { state: 'disabled', kind: id.kind, name: id.name };
}

export async function startManagedService(info, options = {}) {
  const env = options.env ?? process.env;
  if (info.kind === 'systemd') {
    await runCmd('systemctl', ['--user', 'restart', info.name], env, 15_000);
    return true;
  }
  if (info.kind === 'launchd') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    const domain = `gui/${uid}`;
    try { await runCmd('launchctl', ['bootout', `${domain}/${info.name}`], env, 5_000); } catch { /* Not loaded yet. */ }
    try {
      await runCmd('launchctl', ['bootstrap', domain, info.file], env, 10_000);
    } catch {
      // Fallback for older macOS launchctl.
      await runCmd('launchctl', ['load', '-w', info.file], env, 10_000);
    }
    return true;
  }
  return false;
}

export async function stopManagedService(service, options = {}) {
  const env = options.env ?? process.env;
  if (!service?.kind || !service?.name) return false;
  if (service.kind === 'systemd') {
    try {
      await runCmd('systemctl', ['--user', 'stop', service.name], env, 10_000);
      return true;
    } catch { return false; }
  }
  if (service.kind === 'launchd') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    const domain = `gui/${uid}`;
    try {
      await runCmd('launchctl', ['bootout', `${domain}/${service.name}`], env, 10_000);
      return true;
    } catch {
      const id = serviceIdentifiers(options.dataDir || defaultDataDir(env), 'darwin', env);
      if (existsSync(id.file)) {
        try {
          await runCmd('launchctl', ['unload', id.file], env, 10_000);
          return true;
        } catch { return false; }
      }
      return false;
    }
  }
  return false;
}
