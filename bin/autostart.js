import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installRoot, standalone } from './standalone.js';

const execFileAsync = promisify(execFile);
export const MANAGED_MARKER = 'Managed by Gate CLI';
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

export function isManagedServiceFile(file) {
  if (!file || !existsSync(file)) return false;
  try {
    return readFileSync(file, 'utf8').includes(MANAGED_MARKER);
  } catch {
    return false;
  }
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

function splitExecTokens(execLine) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < execLine.length) {
        cur += execLine[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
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

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(text) {
  return String(text)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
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

function parseSystemdGateInfo(content, home) {
  if (/GATE_ACCOUNT\s*=\s*1\b/.test(content) || /GATE_SOCKET\s*=/.test(content)) return null;
  const execMatches = [...content.matchAll(/^\s*ExecStart\s*=\s*(.+)$/gm)].map((m) => m[1].trim());
  if (!execMatches.length) return null;
  const execText = execMatches.join(' ');
  const looksLikeGate = /(?:^|[\s/"'])(?:gate(?:\.js)?|server\/dist\/index\.js)(?:$|[\s"'])/i.test(execText)
    || /\/gate\/(?:bin\/gate\.js|server\/dist\/index\.js)/i.test(execText);
  if (!looksLikeGate) return null;

  const tokens = splitExecTokens(execMatches[0]);
  let dataDir;
  const envMatch = content.match(/GATE_DATA_DIR=([^\s"']+)/);
  if (envMatch) dataDir = path.resolve(expandHome(envMatch[1], home));
  else {
    const idx = tokens.findIndex((t) => t === '-d' || t === '--data-dir');
    if (idx >= 0 && tokens[idx + 1]) dataDir = path.resolve(expandHome(tokens[idx + 1], home));
    else {
      const eq = tokens.find((t) => t.startsWith('--data-dir='));
      dataDir = eq ? path.resolve(expandHome(eq.slice('--data-dir='.length), home)) : path.resolve(path.join(home, '.gate'));
    }
  }
  return { dataDir, command: tokens[0] || '', args: tokens.slice(1), execLine: execText };
}

function parseLaunchdGateInfo(content, home) {
  if (content.includes('GATE_ACCOUNT') || content.includes('GATE_SOCKET')) return null;
  const looksLikeGate = /(?:gate\.js|\/gate<|server\/dist\/index\.js|gate-runtime)/i.test(content);
  if (!looksLikeGate) return null;

  const argsBlock = content.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] || '';
  const args = [...argsBlock.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => xmlUnescape(m[1]));

  let dataDir;
  const envMatch = content.match(/<key>GATE_DATA_DIR<\/key>\s*<string>([^<]+)<\/string>/);
  if (envMatch) {
    dataDir = path.resolve(expandHome(xmlUnescape(envMatch[1].trim()), home));
  } else {
    const idx = args.findIndex((a) => a === '-d' || a === '--data-dir');
    if (idx >= 0 && args[idx + 1]) dataDir = path.resolve(expandHome(args[idx + 1], home));
    else dataDir = path.resolve(path.join(home, '.gate'));
  }
  const label = content.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/)?.[1] || '';
  return { dataDir, command: args[0] || '', args: args.slice(1), execLine: args.join(' '), label: xmlUnescape(label) };
}

export function detectExternalService(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = defaultHome(env);
  const targetDir = path.resolve(dataDir);
  const own = serviceIdentifiers(targetDir, platform, env);

  // If the canonical service path itself exists without Gate's managed marker,
  // it belongs to the user — never overwrite, disable, or delete it.
  if (own.file && existsSync(own.file) && !isManagedServiceFile(own.file)) {
    return {
      name: path.basename(own.file),
      label: own.name,
      file: own.file,
      kind: own.kind,
      userScope: own.kind === 'systemd' ? !path.resolve(own.file).startsWith('/etc/systemd/system') : undefined,
    };
  }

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
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (content.includes(MANAGED_MARKER)) continue;
        if (path.resolve(full) === path.resolve(own.file)) {
          return {
            name: entry,
            file: full,
            kind: 'systemd',
            userScope: !path.resolve(full).startsWith('/etc/systemd/system'),
          };
        }
        const info = parseSystemdGateInfo(content, home);
        if (info && path.resolve(info.dataDir) === targetDir) {
          return {
            name: entry,
            file: full,
            kind: 'systemd',
            userScope: !path.resolve(full).startsWith('/etc/systemd/system'),
          };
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
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (content.includes(MANAGED_MARKER)) continue;
        if (path.resolve(full) === path.resolve(own.file)) {
          return { name: entry, label: own.name, file: full, kind: 'launchd' };
        }
        const info = parseLaunchdGateInfo(content, home);
        if (info && path.resolve(info.dataDir) === targetDir) {
          return { name: entry, label: info.label || entry.replace(/\.plist$/, ''), file: full, kind: 'launchd' };
        }
      }
    }
  }
  return null;
}

export async function listManagedServices(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = defaultHome(env);
  const found = [];

  if (platform === 'linux') {
    const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const dirs = options.systemdDirs ?? [path.join(configHome, 'systemd', 'user')];
    for (const dir of dirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        if (!entry.endsWith('.service')) continue;
        const full = path.join(dir, entry);
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (!content.includes(MANAGED_MARKER)) continue;
        const info = parseSystemdGateInfo(content, home);
        found.push({
          kind: 'systemd',
          name: entry,
          file: full,
          dataDir: info?.dataDir || path.resolve(path.join(home, '.gate')),
          command: info?.command || '',
          args: info?.args || [],
          execLine: info?.execLine || '',
        });
      }
    }
  } else if (platform === 'darwin') {
    const dirs = options.launchdDirs ?? [path.join(home, 'Library', 'LaunchAgents')];
    for (const dir of dirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        if (!entry.endsWith('.plist')) continue;
        const full = path.join(dir, entry);
        let content;
        try { content = readFileSync(full, 'utf8'); } catch { continue; }
        if (!content.includes(MANAGED_MARKER)) continue;
        const info = parseLaunchdGateInfo(content, home);
        found.push({
          kind: 'launchd',
          name: info?.label || entry.replace(/\.plist$/, ''),
          file: full,
          dataDir: info?.dataDir || path.resolve(path.join(home, '.gate')),
          command: info?.command || '',
          args: info?.args || [],
          execLine: info?.execLine || '',
        });
      }
    }
  } else if (platform === 'win32') {
    try {
      const { stdout } = await runCmd('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], env, 5_000);
      for (const line of stdout.split(/\r?\n/)) {
        const match = line.match(/^\s*(Gate(?:-[a-f0-9]{8})?)\s+REG_SZ\s+(.+)$/i);
        if (!match) continue;
        const valueName = match[1];
        const vbsMatch = match[2].match(/"([^"]+\.vbs)"/i);
        const vbsPath = vbsMatch?.[1] || '';
        let content = '';
        try { content = vbsPath ? readFileSync(vbsPath, 'utf8') : ''; } catch { continue; }
        if (!content.includes(MANAGED_MARKER)) continue;
        const cmdMatch = content.match(/cmd\.exe \/c """"([^"]+)""""/i);
        const dataMatch = content.match(/(?:-d|--data-dir)\s+""([^"]+)""/);
        found.push({
          kind: 'windows-run',
          name: valueName,
          file: vbsPath,
          dataDir: dataMatch ? path.resolve(dataMatch[1]) : path.dirname(vbsPath),
          command: cmdMatch?.[1] || '',
          args: [],
          execLine: content,
        });
      }
    } catch { /* Registry query unavailable or empty. */ }
  }
  return found;
}

async function runCmd(cmd, args, env = process.env, timeout = 10_000) {
  return execFileAsync(cmd, args, { env, timeout });
}

export async function isExternalServiceActive(external, env = process.env) {
  if (!external) return false;
  if (external.kind === 'systemd') {
    const args = external.userScope === false
      ? ['is-active', external.name]
      : ['--user', 'is-active', external.name];
    try {
      const { stdout } = await runCmd('systemctl', args, env, 3_000);
      return /^(?:active|activating|reloading)\b/i.test(stdout.trim());
    } catch {
      return false;
    }
  }
  if (external.kind === 'launchd') {
    try {
      const { stdout } = await runCmd('launchctl', ['list', external.label || external.name], env, 3_000);
      return /"PID"\s*=\s*\d+/i.test(stdout);
    } catch {
      return false;
    }
  }
  return false;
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

async function isSystemdUnitEnabled(unitName, env = process.env) {
  try {
    const { stdout } = await runCmd('systemctl', ['--user', 'is-enabled', unitName], env, 5_000);
    const out = stdout.trim().toLowerCase();
    // Real `systemctl is-enabled` prints `enabled`/`enabled-runtime`/`static` and exits 0;
    // simple mock shims may exit 0 with empty stdout.
    if (!out) return true;
    return /^(?:enabled|enabled-runtime|static|linked|linked-runtime|alias)\b/.test(out);
  } catch {
    return false;
  }
}

async function isLinuxLingerEnabled(env = process.env) {
  const user = env.USER || env.LOGNAME || '';
  if (user) {
    try {
      const { stdout } = await runCmd('loginctl', ['show-user', user, '-p', 'Linger'], env, 3_000);
      if (/Linger=no/i.test(stdout)) return false;
      if (/Linger=yes/i.test(stdout)) return true;
    } catch { /* Fall back to linger marker file. */ }
    if (existsSync(path.join('/var/lib/systemd/linger', user))) return true;
  }
  return false;
}

async function tryEnableLinuxLinger(env = process.env) {
  const user = env.USER || env.LOGNAME || '';
  const args = user ? ['--no-ask-password', 'enable-linger', user] : ['--no-ask-password', 'enable-linger'];
  try {
    await runCmd('loginctl', args, env, 5_000);
    return true;
  } catch {
    return false;
  }
}

export async function getAutostartStatus(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolved = path.resolve(dataDir);
  const external = detectExternalService(resolved, options);
  if (external) {
    const active = await isExternalServiceActive(external, env);
    return { state: 'external', service: external.name, kind: external.kind, active };
  }

  const id = serviceIdentifiers(resolved, platform, env);
  const state = readCliState(resolved);
  if (id.kind === 'unsupported') return { state: 'unsupported', reason: `platform ${platform}` };

  if (id.kind === 'systemd') {
    if (isManagedServiceFile(id.file)) {
      const probe = await hasSystemdUserSession(env);
      if (probe.ok) {
        const actuallyEnabled = await isSystemdUnitEnabled(id.name, env);
        if (!actuallyEnabled) {
          return { state: state.autostart === 'disabled' ? 'disabled' : 'unconfigured', kind: 'systemd', name: id.name };
        }
      }
      const linger = await isLinuxLingerEnabled(env);
      const scope = linger ? 'boot' : 'login';
      const detail = linger
        ? 'systemd user service'
        : "starts when you sign in; run 'loginctl enable-linger' to start at boot without signing in";
      return { state: 'enabled', kind: 'systemd', name: id.name, file: id.file, scope, lingerEnabled: linger, detail };
    }
    if (state.autostart === 'disabled') return { state: 'disabled', kind: 'systemd', name: id.name };
    const probe = await hasSystemdUserSession(env);
    if (!probe.ok) return { state: 'unsupported', kind: 'systemd', reason: probe.reason };
    return { state: 'unconfigured', kind: 'systemd', name: id.name };
  }

  if (id.kind === 'launchd') {
    if (isManagedServiceFile(id.file)) {
      return { state: 'enabled', kind: 'launchd', name: id.name, file: id.file, scope: 'login', detail: 'macOS LaunchAgent; starts when you sign in' };
    }
    if (state.autostart === 'disabled') return { state: 'disabled', kind: 'launchd', name: id.name };
    return { state: 'unconfigured', kind: 'launchd', name: id.name };
  }

  if (id.kind === 'windows-run') {
    if (isManagedServiceFile(id.file)) {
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
    const active = await isExternalServiceActive(external, env);
    return { state: 'external', service: external.name, kind: external.kind, active };
  }
  const id = serviceIdentifiers(resolved, platform, env);
  if (id.kind === 'unsupported') {
    return { state: 'unsupported', reason: `platform ${platform}` };
  }
  // Never overwrite a user-owned service file at the same path.
  if (id.file && existsSync(id.file) && !isManagedServiceFile(id.file)) {
    return { state: 'external', service: id.name, kind: id.kind, active: false };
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
    const prevContent = existsSync(id.file) ? readFileSync(id.file, 'utf8') : null;
    const content = renderSystemdUnit({ ...cmdSpec, dataDir: resolved, unitName: id.name });
    try {
      writeFileSync(id.file, content, { mode: 0o600 });
      await runCmd('systemctl', ['--user', 'daemon-reload'], env);
      await runCmd('systemctl', ['--user', 'enable', id.name], env);
    } catch (error) {
      // Restore previous unit file (or remove the newly created one) so failed enable never leaves stale state.
      if (prevContent !== null) {
        try { writeFileSync(id.file, prevContent, { mode: 0o600 }); } catch { /* best effort */ }
      } else {
        rmSync(id.file, { force: true });
      }
      try { await runCmd('systemctl', ['--user', 'daemon-reload'], env); } catch { /* best effort */ }
      const detail = (error.stderr || error.message || '').trim().split('\n')[0];
      return { state: 'unsupported', kind: 'systemd', reason: detail || 'systemctl enable failed' };
    }
    if (!(await isLinuxLingerEnabled(env))) {
      await tryEnableLinuxLinger(env);
    }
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
    const prevContent = existsSync(id.file) ? readFileSync(id.file, 'utf8') : null;
    const vbs = renderWindowsVbs({ ...cmdSpec, dataDir: resolved });
    const runValue = `wscript.exe //B //NoLogo "${id.file}"`;
    try {
      writeFileSync(id.file, vbs, { mode: 0o600 });
      await runCmd('reg', [
        'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
        '/v', id.name, '/t', 'REG_SZ', '/d', runValue, '/f',
      ], env);
    } catch (error) {
      if (prevContent !== null) {
        try { writeFileSync(id.file, prevContent, { mode: 0o600 }); } catch { /* best effort */ }
      } else {
        rmSync(id.file, { force: true });
      }
      const detail = (error.stderr || error.message || '').trim().split('\n')[0];
      return { state: 'unsupported', kind: 'windows-run', reason: detail || 'reg add failed' };
    }
    writeCliState(resolved, { autostart: 'enabled', port: String(port), host: String(host) });
    return getAutostartStatus(resolved, { platform, env });
  }

  return { state: 'unsupported' };
}

export async function disableManagedService(service, options = {}) {
  const env = options.env ?? process.env;
  if (!service?.kind || !service.file) return false;
  // Never disable or delete a user-owned service file that does not carry Gate's managed marker.
  if (!isManagedServiceFile(service.file)) return false;

  if (service.kind === 'systemd') {
    try { await runCmd('systemctl', ['--user', 'disable', service.name], env); } catch { /* Best effort if session gone. */ }
    rmSync(service.file, { force: true });
    try { await runCmd('systemctl', ['--user', 'daemon-reload'], env); } catch { /* Best effort. */ }
    return true;
  }
  if (service.kind === 'launchd') {
    rmSync(service.file, { force: true });
    return true;
  }
  if (service.kind === 'windows-run') {
    try {
      await runCmd('reg', [
        'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
        '/v', service.name, '/f',
      ], env);
    } catch { /* Entry may already be absent. */ }
    rmSync(service.file, { force: true });
    return true;
  }
  return false;
}

export async function disableAutostart(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const persistPreference = options.persistPreference ?? true;
  const resolved = path.resolve(dataDir);
  const id = serviceIdentifiers(resolved, platform, env);

  await disableManagedService(id, { env });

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
      if (isManagedServiceFile(id.file)) {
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
