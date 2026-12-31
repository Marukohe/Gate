import { createHmac } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
// @ts-expect-error bin/*.js are plain ESM modules without TypeScript declarations
import { shouldRunForeground, displayUrl, findDataDirHolder, inspectUpdateRestartState, npmUninstallInvocation, startBackground, stopInstance, uninstallGate, windowsUninstallInvocation } from '../../../bin/lifecycle.js';
import {
  detectExternalService,
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
  launchCommand,
  listManagedServices,
  readCliState,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsVbs,
  serviceIdentifiers,
  startManagedService,
  stopManagedService,
// @ts-expect-error bin/*.js are plain ESM modules without TypeScript declarations
} from '../../../bin/autostart.js';
// @ts-expect-error bin/*.js are plain ESM modules without TypeScript declarations
import { inspectRunning, isGateCommandLine, isGateProcessArgv, probeRunningState, runningRecordPath } from '../../../bin/standalone.js';
import {
  HELP_TEXT,
  RESTART_GENERIC_HINT,
  formatAlreadyRunningConflict,
  formatAlreadyRunningTty,
  formatAutostartUpdated,
  formatInstallOutcome,
  formatLinkBlock,
  formatPortInUse,
  formatStartFailed,
  formatStarted,
  formatStatus,
  formatStopped,
  formatUnresponsiveGate,
  formatUpdated,
  supportsColor,
// @ts-expect-error bin/*.js are plain ESM modules without TypeScript declarations
} from '../../../bin/messages.js';
import {
  detectLanIpv4,
  isLanAddress,
  isRfc1918Ipv4,
  isVirtualOrVpnInterface,
  isWsl,
  parseDarwinDefaultRouteInterface,
  parseLinuxDefaultRouteInterface,
  parseSshConnection,
  parseWindowsDefaultRouteIp,
  resolveLinkPresentation,
// @ts-expect-error bin/*.js are plain ESM modules without TypeScript declarations
} from '../../../bin/network.js';

const execFileAsync = promisify(execFile);

function makeFakeCmd(dir: string, name: string, body: string) {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function writeStandaloneVersionFixture(root: string, versionName = 'build.1') {
  const vdir = path.join(root, 'versions', versionName);
  mkdirSync(path.join(vdir, 'bin'), { recursive: true });
  writeFileSync(path.join(vdir, 'standalone.json'), JSON.stringify({ asset: 'gate-bun-linux-x64', version: '1.10.8' }));
  writeFileSync(path.join(vdir, 'runtime'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(path.join(vdir, 'bin', 'gate.js'), '// stub\n');
  writeFileSync(path.join(root, 'current'), `${versionName}\n`);
  return vdir;
}

describe('CLI foreground vs background detection', () => {
  it('runs in background only in an interactive terminal without service/container markers', () => {
    expect(shouldRunForeground({
      foreground: false, env: {}, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(false);

    // Explicit foreground / account Gate
    expect(shouldRunForeground({
      foreground: true, env: {}, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: { GATE_FOREGROUND: '1' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: { GATE_ACCOUNT: '1' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: { GATE_SOCKET: '/tmp/gate.sock' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);

    // Non-TTY stdout/stdin
    expect(shouldRunForeground({
      foreground: false, env: {}, stdoutIsTTY: false, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: {}, stdoutIsTTY: true, stdinIsTTY: false, containerMarkers: [],
    })).toBe(true);

    // Desktop terminals often inherit INVOCATION_ID / JOURNAL_STREAM / NOTIFY_SOCKET from gnome-shell;
    // those MUST NOT force foreground mode when stdin/stdout are a TTY!
    expect(shouldRunForeground({
      foreground: false,
      env: { INVOCATION_ID: 'abc', JOURNAL_STREAM: '8:123', NOTIFY_SOCKET: '/run/user/1000/systemd/notify', SYSTEMD_EXEC_PID: '99999' },
      pid: 12345,
      stdoutIsTTY: true,
      stdinIsTTY: true,
      containerMarkers: [],
    })).toBe(false);
    // Matching SYSTEMD_EXEC_PID (even on a TTYPath= service) DOES force foreground.
    expect(shouldRunForeground({
      foreground: false,
      env: { SYSTEMD_EXEC_PID: '12345' },
      pid: 12345,
      stdoutIsTTY: true,
      stdinIsTTY: true,
      containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: { XPC_SERVICE_NAME: 'com.marukohe.gate' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    // macOS Terminal sets XPC_SERVICE_NAME=0 or application.* — must NOT force foreground
    expect(shouldRunForeground({
      foreground: false, env: { XPC_SERVICE_NAME: '0' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(false);
    expect(shouldRunForeground({
      foreground: false, env: { XPC_SERVICE_NAME: 'application.com.apple.Terminal.12345' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(false);
    expect(shouldRunForeground({
      foreground: false, env: { container: 'docker' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
    expect(shouldRunForeground({
      foreground: false, env: { CI: 'true' }, stdoutIsTTY: true, stdinIsTTY: true, containerMarkers: [],
    })).toBe(true);
  });

  it('formats browser-friendly display URLs', () => {
    expect(displayUrl('0.0.0.0', 3030)).toBe('http://localhost:3030');
    expect(displayUrl('127.0.0.1', 4040)).toBe('http://localhost:4040');
    expect(displayUrl('::', 3030)).toBe('http://localhost:3030');
    expect(displayUrl('192.168.1.10', 8080)).toBe('http://192.168.1.10:8080');
  });
});

describe('Autostart service generation, fake systemctl/launchctl/reg, and external detection', () => {
  it('enables, reports boot vs login scope, starts, stops, and disables Linux systemd user service using fake systemctl/loginctl', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-autostart-linux-'));
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      const fakeBin = path.join(dir, 'bin');
      const logFile = path.join(dir, 'cmd.log');
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(home, { recursive: true });

      makeFakeCmd(fakeBin, 'systemctl', `echo "systemctl $*" >> "${logFile}"`);
      // Simulate loginctl where enable-linger fails (polkit denied) -> stays Linger=no
      makeFakeCmd(fakeBin, 'loginctl', `echo "loginctl $*" >> "${logFile}"\nif echo "$*" | grep -q enable-linger; then exit 1; fi\necho "Linger=no"`);

      const env = {
        HOME: home,
        USER: 'testuser',
        XDG_CONFIG_HOME: path.join(home, '.config'),
        PATH: `${fakeBin}:/usr/bin:/bin`,
      };
      const systemdDirs = [path.join(home, '.config', 'systemd', 'user')];

      const enabled = await enableAutostart({
        dataDir,
        port: 4321,
        host: '127.0.0.1',
        platform: 'linux',
        env,
        isStandalone: false,
        execPath: '/usr/bin/node',
        gateEntry: '/opt/gate/bin/gate.js',
        systemdDirs,
      });

      expect(enabled.state).toBe('enabled');
      expect(enabled.scope).toBe('login');
      expect(enabled.detail).toContain('loginctl enable-linger');

      const unitPath = serviceIdentifiers(dataDir, 'linux', env).file;
      const unitText = readFileSync(unitPath, 'utf8');
      expect(unitText).toContain('# Managed by Gate CLI');
      expect(unitText).toContain('ExecStart=/usr/bin/node /opt/gate/bin/gate.js --foreground -p 4321 -h 127.0.0.1 -d ');
      expect(unitText).toContain('GATE_MANAGED_SERVICE=systemd:gate.service');
      expect(unitText).not.toContain('GATE_TOKEN');
      expect(unitText).not.toContain('#token=');

      // With Linger=yes it honestly reports boot scope.
      makeFakeCmd(fakeBin, 'loginctl', 'echo "Linger=yes"');
      const bootStatus = await getAutostartStatus(dataDir, { platform: 'linux', env, systemdDirs });
      expect(bootStatus.scope).toBe('boot');

      await startManagedService(enabled, { env });
      await stopManagedService({ kind: 'systemd', name: enabled.name }, { env });
      await disableAutostart(dataDir, { platform: 'linux', env });

      expect(existsSync(unitPath)).toBe(false);
      expect(readCliState(dataDir).autostart).toBe('disabled');
      const disabledStatus = await getAutostartStatus(dataDir, { platform: 'linux', env, systemdDirs });
      expect(disabledStatus.state).toBe('disabled');

      const calls = readFileSync(logFile, 'utf8');
      expect(calls).toContain('systemctl --user daemon-reload');
      expect(calls).toContain('systemctl --user enable gate.service');
      expect(calls).toContain('loginctl --no-ask-password enable-linger testuser');
      expect(calls).toContain('systemctl --user restart gate.service');
      expect(calls).toContain('systemctl --user stop gate.service');
      expect(calls).toContain('systemctl --user disable gate.service');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-enables Linux linger when allowed, and falls back to detached launch when linger=no cannot be enabled', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-linger-mode-'));
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      const fakeBin = path.join(dir, 'bin');
      const cmdLog = path.join(dir, 'cmd.log');
      const lingerFlag = path.join(dir, 'linger.state');
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(home, { recursive: true });

      // Subcase A: enable-linger fails (stays Linger=no) -> keeps login unit enabled, launches THIS run detached (NOT via systemctl restart)
      makeFakeCmd(fakeBin, 'systemctl', `echo "systemctl $*" >> "${cmdLog}"\nexit 0`);
      makeFakeCmd(fakeBin, 'loginctl', [
        `echo "loginctl $*" >> "${cmdLog}"`,
        'if echo "$*" | grep -q enable-linger; then exit 1; fi',
        'echo "Linger=no"',
      ].join('\n'));

      const probe = net.createServer();
      await once(probe.listen(0, '127.0.0.1'), 'listening');
      const port = (probe.address() as AddressInfo).port;
      probe.close();

      const env = {
        ...process.env,
        HOME: home,
        USER: 'testuser',
        XDG_CONFIG_HOME: path.join(home, '.config'),
        PATH: `${fakeBin}:/usr/bin:/bin`,
        GATE_PREVIEW_PORT: 'off',
      };
      const systemdDirs = [path.join(home, '.config', 'systemd', 'user')];
      const gateEntry = path.join(repoRoot, 'bin', 'gate.js');

      const started = await startBackground({
        dataDir, port: String(port), host: '127.0.0.1', explicitPort: true, explicitHost: true,
        env, platform: 'linux', isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs,
      });
      expect(started.ok).toBe(true);
      expect(started.autostart?.state).toBe('enabled');
      expect(started.autostart?.scope).toBe('login');
      expect(started.running?.service).toBeNull();
      const callsA = readFileSync(cmdLog, 'utf8');
      expect(callsA).toContain('loginctl --no-ask-password enable-linger testuser');
      expect(callsA).toContain('systemctl --user enable gate.service');
      expect(callsA).not.toContain('systemctl --user restart gate.service');
      await stopInstance(dataDir, { env, platform: 'linux' });

      // Subcase B: enable-linger succeeds -> flips to Linger=yes -> scope becomes 'boot'
      writeFileSync(lingerFlag, 'no');
      makeFakeCmd(fakeBin, 'loginctl', [
        `if echo "$*" | grep -q enable-linger; then echo yes > "${lingerFlag}"; exit 0; fi`,
        `echo "Linger=$(cat "${lingerFlag}")"`,
      ].join('\n'));
      const bootEnabled = await enableAutostart({
        dataDir, port, host: '127.0.0.1', platform: 'linux', env,
        isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs,
      });
      expect(bootEnabled.state).toBe('enabled');
      expect(bootEnabled.scope).toBe('boot');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('detects existing external systemd & launchd services for the same dataDir and skips creating duplicates', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-external-svc-'));
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      const otherDir = path.join(home, '.gate-other');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      const launchdDir = path.join(home, 'Library', 'LaunchAgents');
      mkdirSync(systemdDir, { recursive: true });
      mkdirSync(launchdDir, { recursive: true });

      // Real-world style external systemd unit (like gate-source-3030.service)
      writeFileSync(path.join(systemdDir, 'gate-source-3030.service'), [
        '[Unit]',
        'Description=Gate from source',
        '[Service]',
        `Environment="GATE_DATA_DIR=${dataDir}"`,
        'ExecStart=/opt/tools/bun /srv/gate/server/dist/index.js',
      ].join('\n'));

      // Account Gate unit must NOT be confused with a main Gate service
      writeFileSync(path.join(systemdDir, 'gate-account.service'), [
        '[Service]',
        'Environment="GATE_ACCOUNT=1"',
        `Environment="GATE_DATA_DIR=${otherDir}"`,
        'ExecStart=/opt/tools/bun /srv/gate/server/dist/index.js',
      ].join('\n'));

      const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: '/usr/bin:/bin' };
      const ext = detectExternalService(dataDir, { platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(ext?.name).toBe('gate-source-3030.service');

      const noExt = detectExternalService(otherDir, { platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(noExt).toBeNull();

      // enableAutostart refuses to create a duplicate when external service exists.
      const res = await enableAutostart({ dataDir, port: 3030, host: '0.0.0.0', platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(res.state).toBe('external');
      expect(existsSync(path.join(systemdDir, 'gate.service'))).toBe(false);

      // Refuses to start a second Gate when an external service already manages this dataDir (no port suggestion!)
      const blocked = await startBackground({
        dataDir, port: '18941', host: '0.0.0.0', explicitPort: true,
        platform: 'linux', env, systemdDirs: [systemdDir],
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.externalManaged).toBe(true);
      expect(blocked.service).toBe('gate-source-3030.service');

      // macOS external LaunchAgent detection (ignoring account Gate plists)
      writeFileSync(path.join(launchdDir, 'com.marukohe.gate.account.abc.plist'), '<plist><string>gate.js</string></plist>');
      writeFileSync(path.join(launchdDir, 'com.custom.mygate.plist'), [
        '<plist><dict>',
        '<key>ProgramArguments</key><array><string>/usr/local/bin/gate</string></array>',
        `<key>GATE_DATA_DIR</key><string>${dataDir}</string>`,
        '</dict></plist>',
      ].join('\n'));
      const macExt = detectExternalService(dataDir, { platform: 'darwin', env, launchdDirs: [launchdDir] });
      expect(macExt?.name).toBe('com.custom.mygate.plist');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates clean macOS LaunchAgent plist and Windows VBS autostart entries without tokens', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-autostart-cross-'));
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate-custom');
      const fakeBin = path.join(dir, 'bin');
      const logFile = path.join(dir, 'cmd.log');
      mkdirSync(fakeBin, { recursive: true });
      makeFakeCmd(fakeBin, 'launchctl', `echo "launchctl $*" >> "${logFile}"`);
      makeFakeCmd(fakeBin, 'reg', `echo "reg $*" >> "${logFile}"`);

      const env = { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin` };
      const macInfo = await enableAutostart({
        dataDir, port: 4444, host: '127.0.0.1', platform: 'darwin', env,
        isStandalone: false, execPath: '/opt/bun', gateEntry: '/opt/gate/bin/gate.js',
        launchdDirs: [path.join(home, 'Library', 'LaunchAgents')],
      });
      expect(macInfo.state).toBe('enabled');
      expect(macInfo.scope).toBe('login');
      const plist = readFileSync(macInfo.file, 'utf8');
      expect(plist).toContain('<string>--foreground</string>');
      expect(plist).toContain('<string>4444</string>');
      expect(plist).not.toContain('GATE_TOKEN');
      await startManagedService(macInfo, { env });
      await stopManagedService({ kind: 'launchd', name: macInfo.name }, { dataDir, env });
      await disableAutostart(dataDir, { platform: 'darwin', env });
      expect(existsSync(macInfo.file)).toBe(false);

      const winInfo = await enableAutostart({
        dataDir, port: 5555, host: '0.0.0.0', platform: 'win32', env,
        isStandalone: true, root: 'C:\\Users\\demo\\AppData\\Local\\Gate',
      });
      expect(winInfo.state).toBe('enabled');
      expect(winInfo.scope).toBe('login');
      const vbs = readFileSync(winInfo.file, 'utf8');
      expect(vbs).toContain('WScript.Shell');
      expect(vbs).toContain('--foreground');
      expect(vbs).toContain('5555');
      expect(vbs).not.toContain('GATE_TOKEN');
      await disableAutostart(dataDir, { platform: 'win32', env });
      expect(existsSync(winInfo.file)).toBe(false);

      const calls = readFileSync(logFile, 'utf8');
      expect(calls).toContain('launchctl bootstrap');
      expect(calls).toContain('launchctl bootout');
      expect(calls).toContain('reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
      expect(calls).toContain('reg delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');

      // Pure renderer checks
      expect(renderSystemdUnit({ command: '/a/gate', args: ['--foreground'], dataDir, unitName: 'gate.service' })).toContain('UMask=0077');
      expect(renderLaunchdPlist({ label: 'com.marukohe.gate', command: '/a/gate', args: ['--foreground'], dataDir })).toContain('<key>RunAtLoad</key>');
      expect(renderWindowsVbs({ command: 'C:\\Gate\\gate.cmd', args: ['--foreground'], dataDir })).toContain('shell.Run');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stopInstance safety and uninstallGate', () => {
  it('refuses to kill an unrelated process planted in standalone-running.json', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-safe-stop-'));
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      // Plant sleeper PID with a fake key & closed port — cryptographic proof MUST fail.
      writeFileSync(runningRecordPath(dir), JSON.stringify({
        pid: sleeper.pid,
        url: 'http://127.0.0.1:1',
        key: 'a'.repeat(64),
      }));
      const res = await stopInstance(dir);
      expect(res.stopped).toBe(false);
      // Sleeper MUST still be alive!
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
    } finally {
      sleeper.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uninstalls standalone program files & autostart while preserving user data and rejects --purge as unknown option', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-uninstall-'));
    try {
      const home = path.join(dir, 'home');
      const root = path.join(home, '.local', 'share', 'gate');
      const binDir = path.join(home, '.local', 'bin');
      const dataDir = path.join(home, '.gate');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      writeStandaloneVersionFixture(root, 'build.1');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(systemdDir, { recursive: true });

      writeFileSync(path.join(root, 'gate'), '#!/bin/sh\n', { mode: 0o755 });
      symlinkSync(path.join(root, 'gate'), path.join(binDir, 'gate'));
      writeFileSync(path.join(dataDir, 'gate.db'), 'user-data');
      writeFileSync(path.join(systemdDir, 'gate.service'), `# Managed by Gate CLI\n[Service]\nExecStart=${path.join(root, 'gate')} --foreground -d ${dataDir}\n`);

      const fakeBin = path.join(dir, 'fakebin');
      mkdirSync(fakeBin, { recursive: true });
      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: `${fakeBin}:/usr/bin:/bin` };

      // Passing removed --purge flag MUST fail as unknown option and touch nothing!
      const repoRoot = path.resolve(import.meta.dirname, '../../..');
      const badPurge = spawnSync(process.execPath, [path.join(repoRoot, 'bin', 'gate.js'), 'uninstall', '--purge', '-d', dataDir], {
        env, encoding: 'utf8', timeout: 10_000,
      });
      expect(badPurge.status).toBe(1);
      expect(badPurge.stderr).toContain('--purge');
      expect(existsSync(root)).toBe(true);
      expect(existsSync(path.join(dataDir, 'gate.db'))).toBe(true);

      const keepRes = await uninstallGate({
        dataDir, env, platform: 'linux', isStandalone: true, root, binDir, systemdDirs: [systemdDir],
      });
      expect(keepRes.dataDir).toBe(dataDir);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(path.join(binDir, 'gate'))).toBe(false);
      expect(existsSync(path.join(systemdDir, 'gate.service'))).toBe(false);
      expect(existsSync(path.join(dataDir, 'gate.db'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans up all managed autostart services belonging to this install, aborts if stop fails, and uses npm-cli.js on Windows', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-uninstall-multi-'));
    try {
      const home = path.join(dir, 'home');
      const root = path.join(home, '.local', 'share', 'gate');
      const binDir = path.join(home, '.local', 'bin');
      const dataDefault = path.join(home, '.gate');
      const dataWork = path.join(home, 'work');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      writeStandaloneVersionFixture(root, 'build.1');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(dataDefault, { recursive: true });
      mkdirSync(dataWork, { recursive: true });
      mkdirSync(systemdDir, { recursive: true });

      const launcher = path.join(root, 'gate');
      writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 });
      symlinkSync(launcher, path.join(binDir, 'gate'));
      writeFileSync(path.join(dataDefault, 'gate.db'), 'default-data');
      writeFileSync(path.join(dataWork, 'gate.db'), 'work-data');

      const fakeBin = path.join(dir, 'fakebin');
      mkdirSync(fakeBin, { recursive: true });
      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: `${fakeBin}:/usr/bin:/bin` };

      const idDefault = serviceIdentifiers(dataDefault, 'linux', env);
      const idWork = serviceIdentifiers(dataWork, 'linux', env);
      writeFileSync(idDefault.file, renderSystemdUnit({ command: launcher, args: ['--foreground', '-p', '3030', '-h', '0.0.0.0', '-d', dataDefault], dataDir: dataDefault, unitName: idDefault.name }));
      writeFileSync(idWork.file, renderSystemdUnit({ command: launcher, args: ['--foreground', '-p', '3040', '-h', '0.0.0.0', '-d', dataWork], dataDir: dataWork, unitName: idWork.name }));
      writeFileSync(path.join(systemdDir, 'gate-source-3030.service'), `[Service]\nExecStart=/opt/bun /srv/gate/server/dist/index.js\nEnvironment="GATE_DATA_DIR=${dataDefault}"\n`);

      const managedList = await listManagedServices({ platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(managedList.map((m: { name: string }) => m.name).sort()).toEqual([idDefault.name, idWork.name].sort());

      // 1) If stopping ANY managed Gate fails, uninstall MUST abort without deleting program files!
      await expect(uninstallGate({
        dataDir: dataDefault,
        env,
        platform: 'linux',
        isStandalone: true,
        root,
        binDir,
        systemdDirs: [systemdDir],
        stopFn: async () => ({ stopped: false, error: 'Process 999 did not exit.' }),
      })).rejects.toThrow('Nothing was deleted.');
      expect(existsSync(root)).toBe(true);
      expect(existsSync(dataDefault)).toBe(true);
      expect(existsSync(idWork.file)).toBe(true);

      // 2) Normal uninstall stops both dataDirs, removes both managed services, keeps data and external service
      const stoppedDirs: string[] = [];
      const res = await uninstallGate({
        dataDir: dataDefault,
        env,
        platform: 'linux',
        isStandalone: true,
        root,
        binDir,
        systemdDirs: [systemdDir],
        stopFn: async (d: string) => { stoppedDirs.push(d); return { stopped: false }; },
      });
      expect(stoppedDirs.sort()).toEqual([dataDefault, dataWork].sort());
      expect(existsSync(idDefault.file)).toBe(false);
      expect(existsSync(idWork.file)).toBe(false);
      expect(existsSync(path.join(systemdDir, 'gate-source-3030.service'))).toBe(true);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(path.join(dataDefault, 'gate.db'))).toBe(true);
      expect(existsSync(path.join(dataWork, 'gate.db'))).toBe(true);
      expect(res.removedServices.sort()).toEqual([idDefault.name, idWork.name].sort());

      // 3) Windows npm uninstall uses node.exe + npm-cli.js (never npm.cmd)
      const winInv = npmUninstallInvocation({
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        npmPrefix: 'C:\\Users\\demo\\AppData\\Roaming\\npm',
      });
      expect(winInv.command).toBe('C:\\Program Files\\nodejs\\node.exe');
      expect(winInv.args[0]).toContain('npm-cli.js');
      expect(winInv.args).toContain('@marukohe/gate');

      const capturedCalls: Array<{ cmd: string; args: string[] }> = [];
      await uninstallGate({
        dataDir: dataWork,
        env: { USERPROFILE: home, PATH: '' },
        platform: 'win32',
        isStandalone: false,
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        npmPrefixOverride: 'C:\\Users\\demo\\AppData\\Roaming\\npm',
        stopFn: async () => ({ stopped: false }),
        runCmd: async (cmd: string, args: string[]) => { capturedCalls.push({ cmd, args }); return { stdout: '', stderr: '' }; },
      });
      const npmCall = capturedCalls.find((c) => c.args.includes('@marukohe/gate'));
      expect(npmCall?.cmd).toBe('C:\\Program Files\\nodejs\\node.exe');
      expect(npmCall?.args[0]).toContain('npm-cli.js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats missing host in legacy standalone-running.json as unknown instead of 127.0.0.1', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-legacy-record-'));
    const key = 'b'.repeat(64);
    const server = createServer((req, res) => {
      const challenge = req.headers['x-gate-challenge'];
      if (req.url === '/api/auth') {
        if (typeof challenge === 'string') {
          const proof = createHmac('sha256', key).update(challenge).digest('hex');
          res.setHeader('X-Gate-Proof', proof);
        }
        const ok = req.headers.authorization === 'Bearer legacy-token-123';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authenticated: ok }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      const fakeBin = path.join(dir, 'bin');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(path.join(dataDir, 'token'), 'legacy-token-123\n', { mode: 0o600 });
      writeFileSync(runningRecordPath(dataDir), JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${port}`,
        key,
      }));

      const info = await inspectRunning(dataDir);
      expect(info).not.toBeNull();
      expect(info.host).toBeNull();
      expect(info.port).toBe(port);

      const started = await startBackground({
        dataDir, port: String(port), host: '0.0.0.0', explicitPort: true, explicitHost: true,
        env: { HOME: home, SSH_CONNECTION: '' }, platform: 'linux', lanIp: '192.168.1.10',
      });
      expect(started.ok).toBe(true);
      expect(started.alreadyRunning).toBe(true);
      expect(started.loginLink).toBe(`http://localhost:${port}/#token=legacy-token-123`);
      // Legacy record has unknown host -> NEVER invent an unconfirmed LAN link locally!
      expect(started.presentation?.mode).toBe('local-only');
      expect(started.presentation?.secondaryLink).toBeNull();
      expect(started.presentation?.loopbackOnly).toBe(false);

      // Legacy record with unknown host over LAN SSH -> MUST use SSH forwarding, never a direct LAN link!
      const startedSsh = await startBackground({
        dataDir, port: String(port), host: '0.0.0.0', explicitPort: false, explicitHost: false,
        env: { HOME: home, USER: 'dev', SSH_CONNECTION: '192.168.1.5 52431 192.168.1.10 22' },
        platform: 'linux',
      });
      expect(startedSsh.ok).toBe(true);
      expect(startedSsh.alreadyRunning).toBe(true);
      expect(startedSsh.presentation?.mode).toBe('ssh-far');
      expect(startedSsh.presentation?.sshCommand).toBe(`ssh -L ${port}:localhost:${port} dev@192.168.1.10`);
      expect(startedSsh.presentation?.primaryLink).toBe(`http://localhost:${port}/#token=legacy-token-123`);

      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      makeFakeCmd(fakeBin, 'loginctl', 'echo "Linger=yes"');
      const repoRoot = path.resolve(import.meta.dirname, '../../..');
      const env = {
        HOME: home,
        USER: 'testuser',
        XDG_CONFIG_HOME: path.join(home, '.config'),
        PATH: `${fakeBin}:/usr/bin:/bin`,
      };
      const res = await execFileAsync(process.execPath, [path.join(repoRoot, 'bin', 'gate.js'), 'autostart', 'on', '-d', dataDir], {
        env, encoding: 'utf8', timeout: 10_000,
      });
      expect(res.stdout).toContain('Gate starts with this computer.');
      expect(res.stdout).toContain('gate autostart off');
      const unitText = readFileSync(serviceIdentifiers(dataDir, 'linux', env).file, 'utf8');
      expect(unitText).toContain(`-p ${port} -h 0.0.0.0`);
      expect(readCliState(dataDir).host).toBe('0.0.0.0');

      const hostConflictText = formatAlreadyRunningConflict({
        runningUrl: `http://localhost:${port}`,
        runningHost: '127.0.0.1',
        runningPort: port,
        dataDir,
        requestedPort: undefined,
        requestedHost: '0.0.0.0',
      });
      expect(hostConflictText).toContain('To bind to 0.0.0.0 instead of 127.0.0.1');
      expect(hostConflictText).not.toContain(`To use port ${port}`);
    } finally {
      server.closeAllConnections?.();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognizes a directly launched server/dist/index.js and detects legacy dataDir holders via gate.db', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-direct-srv-'));
    const dataDir = path.join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const probe = net.createServer();
    await once(probe.listen(0, '127.0.0.1'), 'listening');
    const port = (probe.address() as AddressInfo).port;
    probe.close();

    const child = spawn(process.execPath, [serverEntry], {
      env: { ...process.env, GATE_DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(port), GATE_PREVIEW_PORT: 'off' },
      stdio: 'ignore',
    });
    try {
      let info = null;
      for (let i = 0; i < 40; i++) {
        info = await inspectRunning(dataDir);
        if (info) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(info).not.toBeNull();
      expect(info.port).toBe(port);

      rmSync(runningRecordPath(dataDir), { force: true });
      const holder = findDataDirHolder(dataDir, { platform: 'linux' });
      expect(holder).toBe(child.pid);

      const blocked = await startBackground({
        dataDir, port: String(port + 1), host: '127.0.0.1', explicitPort: true,
        env: { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), PATH: '/usr/bin:/bin' },
        platform: 'linux',
        systemdDirs: [path.join(dir, '.config', 'systemd', 'user')],
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.dataDirInUse).toBe(true);
      expect(blocked.pid).toBe(child.pid);
    } finally {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('never overwrites or deletes a user-owned gate.service or com.marukohe.gate.plist and rolls back failed enable', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-own-svc-'));
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      const launchdDir = path.join(home, 'Library', 'LaunchAgents');
      const fakeBin = path.join(dir, 'bin');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(systemdDir, { recursive: true });
      mkdirSync(launchdDir, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      makeFakeCmd(fakeBin, 'loginctl', 'echo "Linger=yes"');

      const env = { HOME: home, USER: 'testuser', XDG_CONFIG_HOME: path.join(home, '.config'), PATH: `${fakeBin}:/usr/bin:/bin` };

      // 1) User-owned gate.service (no Managed by Gate CLI marker)
      const userUnit = path.join(systemdDir, 'gate.service');
      const userUnitContent = '[Unit]\nDescription=My custom Gate service\n[Service]\nExecStart=/usr/local/bin/my-gate\n';
      writeFileSync(userUnit, userUnitContent);

      expect(detectExternalService(dataDir, { platform: 'linux', env, systemdDirs: [systemdDir] })?.name).toBe('gate.service');
      const enRes = await enableAutostart({ dataDir, port: 3030, host: '0.0.0.0', platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(enRes.state).toBe('external');
      expect(readFileSync(userUnit, 'utf8')).toBe(userUnitContent);
      await disableAutostart(dataDir, { platform: 'linux', env });
      expect(existsSync(userUnit)).toBe(true);
      expect(readFileSync(userUnit, 'utf8')).toBe(userUnitContent);

      // 2) User-owned com.marukohe.gate.plist on macOS
      const userPlist = path.join(launchdDir, 'com.marukohe.gate.plist');
      const userPlistContent = '<plist><dict><key>Label</key><string>com.marukohe.gate</string></dict></plist>\n';
      writeFileSync(userPlist, userPlistContent);
      expect(detectExternalService(dataDir, { platform: 'darwin', env, launchdDirs: [launchdDir] })?.name).toBe('com.marukohe.gate.plist');
      const macEn = await enableAutostart({ dataDir, port: 3030, host: '0.0.0.0', platform: 'darwin', env, launchdDirs: [launchdDir] });
      expect(macEn.state).toBe('external');
      expect(readFileSync(userPlist, 'utf8')).toBe(userPlistContent);
      await disableAutostart(dataDir, { platform: 'darwin', env });
      expect(existsSync(userPlist)).toBe(true);

      // 3) systemctl enable failure rolls back newly written unit, and is-enabled=disabled is never reported as enabled
      rmSync(userUnit);
      makeFakeCmd(fakeBin, 'systemctl', 'if [ "$2" = "enable" ]; then echo "Failed to enable" >&2; exit 1; fi\nexit 0');
      const failedEnable = await enableAutostart({
        dataDir, port: 3030, host: '0.0.0.0', platform: 'linux', env,
        isStandalone: false, execPath: '/usr/bin/node', gateEntry: '/opt/gate/bin/gate.js', systemdDirs: [systemdDir],
      });
      expect(failedEnable.state).toBe('unsupported');
      expect(existsSync(userUnit)).toBe(false);
      const afterFail = await getAutostartStatus(dataDir, { platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(afterFail.state).not.toBe('enabled');

      // Existing managed unit disabled via systemd is NOT reported as enabled
      writeFileSync(userUnit, renderSystemdUnit({ command: '/opt/gate', args: ['--foreground'], dataDir, unitName: 'gate.service' }));
      makeFakeCmd(fakeBin, 'systemctl', 'if [ "$2" = "is-enabled" ]; then echo "disabled"; exit 1; fi\nexit 0');
      const disabledUnitStatus = await getAutostartStatus(dataDir, { platform: 'linux', env, systemdDirs: [systemdDir] });
      expect(disabledUnitStatus.state).not.toBe('enabled');

      // 4) When BOTH a Gate-managed unit AND an external service exist for the same dataDir,
      // `gate autostart off` MUST remove Gate's own unit and persist autostart='disabled' while keeping the external unit!
      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      const extUnit = path.join(systemdDir, 'gate-source-3030.service');
      const extUnitContent = `[Unit]\nDescription=External Gate\n[Service]\nEnvironment="GATE_DATA_DIR=${dataDir}"\nExecStart=/opt/bun /srv/gate/server/dist/index.js\n`;
      writeFileSync(extUnit, extUnitContent);
      writeFileSync(userUnit, renderSystemdUnit({ command: '/opt/gate', args: ['--foreground', '-d', dataDir], dataDir, unitName: 'gate.service' }));
      writeFileSync(path.join(dataDir, 'cli-state.json'), JSON.stringify({ autostart: 'enabled', port: '3030', host: '0.0.0.0' }));
      const repoRoot = path.resolve(import.meta.dirname, '../../..');
      const offRes = await execFileAsync(process.execPath, [path.join(repoRoot, 'bin', 'gate.js'), 'autostart', 'off', '-d', dataDir], {
        env, encoding: 'utf8', timeout: 10_000,
      });
      expect(offRes.stdout).toContain('gate-source-3030.service');
      expect(existsSync(userUnit)).toBe(false);
      expect(readCliState(dataDir).autostart).toBe('disabled');
      expect(existsSync(extUnit)).toBe(true);
      expect(readFileSync(extUnit, 'utf8')).toBe(extUnitContent);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches install paths strictly (gate vs gate-beta) and protects unsafe roots and non-Gate files on uninstall', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-safe-uninstall-'));
    try {
      const home = path.join(dir, 'home');
      const rootA = path.join(home, '.local', 'share', 'gate');
      const rootBeta = path.join(home, '.local', 'share', 'gate-beta');
      const binDir = path.join(home, '.local', 'bin');
      const dataA = path.join(home, '.gate');
      const dataBeta = path.join(home, '.gate-beta');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      const fakeBin = path.join(dir, 'fakebin');
      for (const d of [path.join(rootA, 'bin'), binDir, dataA, dataBeta, systemdDir, fakeBin]) {
        mkdirSync(d, { recursive: true });
      }
      writeStandaloneVersionFixture(rootA, 'b1');
      writeStandaloneVersionFixture(rootBeta, 'b1');
      makeFakeCmd(fakeBin, 'systemctl', 'exit 0');
      const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: `${fakeBin}:/usr/bin:/bin` };

      writeFileSync(path.join(rootA, 'gate'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(path.join(rootA, 'bin', 'gate-runtime'), 'rt');
      // Valid installer/selectDirectory temp files SHOULD be cleaned up;
      // non-Gate files/dirs like current.notes, current.data, or dir named current.tmp.123 MUST be kept!
      writeFileSync(path.join(rootA, 'current.tmp.42'), 'stale-temp');
      writeFileSync(path.join(rootA, 'current.12345678-1234-1234-1234-123456789abc'), 'stale-uuid-temp');
      writeFileSync(path.join(rootA, 'bin', 'gate-runtime.12345678-1234-1234-1234-123456789abc'), 'stale-rt-temp');
      writeFileSync(path.join(rootA, 'my-notes.txt'), 'keep-me');
      writeFileSync(path.join(rootA, 'current.notes'), 'keep-notes');
      mkdirSync(path.join(rootA, 'current.data'), { recursive: true });
      writeFileSync(path.join(rootA, 'current.data', 'gate.db'), 'keep-current-data');
      mkdirSync(path.join(rootA, 'current.tmp.999'), { recursive: true });
      writeFileSync(path.join(rootA, 'current.tmp.999', 'keep.txt'), 'dir-never-temp');
      mkdirSync(path.join(rootA, 'versions', 'my-custom-data'), { recursive: true });
      writeFileSync(path.join(rootA, 'versions', 'my-custom-data', 'gate.db'), 'keep-in-versions');
      writeFileSync(path.join(rootA, 'bin', 'my-helper'), 'keep-helper');
      symlinkSync(path.join(rootA, 'gate'), path.join(binDir, 'gate'));

      writeFileSync(path.join(rootBeta, 'gate'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(path.join(dataA, 'gate.db'), 'db-a');
      writeFileSync(path.join(dataA, 'important.txt'), 'user-file');
      writeFileSync(path.join(dataBeta, 'gate.db'), 'db-beta');

      const idA = serviceIdentifiers(dataA, 'linux', env);
      const idBeta = serviceIdentifiers(dataBeta, 'linux', env);
      writeFileSync(idA.file, renderSystemdUnit({ command: path.join(rootA, 'gate'), args: ['--foreground', '-d', dataA], dataDir: dataA, unitName: idA.name }));
      writeFileSync(idBeta.file, renderSystemdUnit({ command: path.join(rootBeta, 'gate'), args: ['--foreground', '-d', dataBeta], dataDir: dataBeta, unitName: idBeta.name }));

      // 1) Manually extracted tarball at ~/Downloads/Gate where ../.. would be $HOME MUST be refused!
      const manualDir = path.join(home, 'Downloads', 'Gate');
      mkdirSync(manualDir, { recursive: true });
      const manualManifest = path.join(manualDir, 'standalone.json');
      writeFileSync(manualManifest, '{}');
      await expect(uninstallGate({
        dataDir: dataA, env, platform: 'linux', isStandalone: true,
        root: home, manifestPath: manualManifest, binDir, systemdDirs: [systemdDir],
        stopFn: async () => ({ stopped: false }),
      })).rejects.toThrow(/unsafe directory|Unrecognized standalone/i);
      expect(existsSync(home)).toBe(true);

      // 2) Pre-flight guard: dataDir inside a Gate version dir (directly, via symlink, or via another managed service!) MUST abort BEFORE stopping any service!
      const nestedData = path.join(rootA, 'versions', 'b1', 'user-data');
      mkdirSync(nestedData, { recursive: true });
      const symlinkData = path.join(home, 'linked-data');
      symlinkSync(nestedData, symlinkData);
      let stopCalledOnOverlap = false;
      for (const dangerousDataDir of [nestedData, symlinkData]) {
        await expect(uninstallGate({
          dataDir: dangerousDataDir, env, platform: 'linux', isStandalone: true,
          root: rootA, manifestPath: path.join(rootA, 'versions', 'b1', 'standalone.json'),
          binDir, systemdDirs: [systemdDir],
          stopFn: async () => { stopCalledOnOverlap = true; return { stopped: false }; },
        })).rejects.toThrow(/Refusing to uninstall: data directory/i);
      }
      // Also when ANOTHER owned managed service points to symlinkData while uninstalling default dataA!
      const idNested = serviceIdentifiers(symlinkData, 'linux', env);
      writeFileSync(idNested.file, renderSystemdUnit({ command: path.join(rootA, 'gate'), args: ['--foreground', '-d', symlinkData], dataDir: symlinkData, unitName: idNested.name }));
      await expect(uninstallGate({
        dataDir: dataA, env, platform: 'linux', isStandalone: true,
        root: rootA, manifestPath: path.join(rootA, 'versions', 'b1', 'standalone.json'),
        binDir, systemdDirs: [systemdDir],
        stopFn: async () => { stopCalledOnOverlap = true; return { stopped: false }; },
      })).rejects.toThrow(/Refusing to uninstall: data directory/i);
      expect(stopCalledOnOverlap).toBe(false);
      rmSync(idNested.file, { force: true });
      rmSync(nestedData, { recursive: true, force: true });

      // 3) Uninstalling `gate` MUST NOT touch `gate-beta`, cleans strict temp files, keeps current.data / current.notes / versions/my-custom-data!
      const stoppedDirs: string[] = [];
      const res = await uninstallGate({
        dataDir: dataA, env, platform: 'linux', isStandalone: true,
        root: rootA, manifestPath: path.join(rootA, 'versions', 'b1', 'standalone.json'),
        binDir, systemdDirs: [systemdDir],
        stopFn: async (d: string) => { stoppedDirs.push(d); return { stopped: false }; },
      });
      expect(stoppedDirs).toEqual([dataA]);
      expect(existsSync(idA.file)).toBe(false);
      expect(existsSync(idBeta.file)).toBe(true);
      expect(existsSync(rootBeta)).toBe(true);
      // Confirmed Gate version dir & valid temp files removed
      expect(existsSync(path.join(rootA, 'versions', 'b1'))).toBe(false);
      expect(existsSync(path.join(rootA, 'current'))).toBe(false);
      expect(existsSync(path.join(rootA, 'current.tmp.42'))).toBe(false);
      expect(existsSync(path.join(rootA, 'current.12345678-1234-1234-1234-123456789abc'))).toBe(false);
      expect(existsSync(path.join(rootA, 'bin', 'gate-runtime'))).toBe(false);
      expect(existsSync(path.join(rootA, 'bin', 'gate-runtime.12345678-1234-1234-1234-123456789abc'))).toBe(false);
      // Non-Gate files/dirs preserved and listed
      expect(existsSync(path.join(rootA, 'my-notes.txt'))).toBe(true);
      expect(existsSync(path.join(rootA, 'current.notes'))).toBe(true);
      expect(existsSync(path.join(rootA, 'current.data', 'gate.db'))).toBe(true);
      expect(existsSync(path.join(rootA, 'current.tmp.999', 'keep.txt'))).toBe(true);
      expect(existsSync(path.join(rootA, 'versions', 'my-custom-data', 'gate.db'))).toBe(true);
      expect(existsSync(path.join(rootA, 'bin', 'my-helper'))).toBe(true);
      expect(res.keptProgramFiles).toEqual(expect.arrayContaining([
        'my-notes.txt', 'current.notes', 'current.data', 'current.tmp.999', 'versions/my-custom-data', 'bin/my-helper',
      ]));
      expect(existsSync(path.join(dataA, 'gate.db'))).toBe(true);
      expect(existsSync(path.join(dataA, 'important.txt'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents copied dataDir from stopping original Gate, aborts uninstall when Gate is paused, and verifies login link token', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-proof-token-'));
    const dataOrig = path.join(dir, 'orig');
    const dataCopy = path.join(dir, 'copy');
    const fakeRoot = path.join(dir, 'install');
    mkdirSync(dataOrig, { recursive: true });
    mkdirSync(dataCopy, { recursive: true });
    writeStandaloneVersionFixture(fakeRoot, 'b1');

    const probe = net.createServer();
    await once(probe.listen(0, '127.0.0.1'), 'listening');
    const port = (probe.address() as AddressInfo).port;
    probe.close();

    const child = spawn(process.execPath, [serverEntry], {
      env: { ...process.env, GATE_DATA_DIR: dataOrig, HOST: '127.0.0.1', PORT: String(port), GATE_PREVIEW_PORT: 'off' },
      stdio: 'ignore',
    });
    try {
      let info = null;
      for (let i = 0; i < 40; i++) {
        info = await inspectRunning(dataOrig);
        if (info) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(info).not.toBeNull();
      const realToken = readFileSync(path.join(dataOrig, 'token'), 'utf8').trim();

      // 1) Copying standalone-running.json to dataCopy (even forging dataDir inside it!) MUST NOT pass proof or stop original!
      const origRecord = JSON.parse(readFileSync(runningRecordPath(dataOrig), 'utf8'));
      writeFileSync(runningRecordPath(dataCopy), JSON.stringify({ ...origRecord, dataDir: dataCopy }));
      expect(await inspectRunning(dataCopy)).toBeNull();
      const copyStop = await stopInstance(dataCopy, { platform: 'linux' });
      expect(copyStop.stopped).toBe(false);
      expect(copyStop.error).toBeUndefined();
      // Original Gate MUST still be alive!
      expect(() => process.kill(child.pid!, 0)).not.toThrow();

      // 2) Running `gate` in a shell with a different GATE_TOKEN MUST verify and print the REAL working token!
      const withWrongEnv = await startBackground({
        dataDir: dataOrig,
        port: String(port),
        host: '127.0.0.1',
        env: { ...process.env, HOME: dir, GATE_TOKEN: 'wrong-token-from-other-shell' },
        platform: 'linux',
      });
      expect(withWrongEnv.ok).toBe(true);
      expect(withWrongEnv.alreadyRunning).toBe(true);
      expect(withWrongEnv.loginLink).toBe(`http://localhost:${port}/#token=${realToken}`);

      // If neither file token nor env GATE_TOKEN matches, MUST NOT print a broken link (loginLink === null)
      const savedTokenFile = readFileSync(path.join(dataOrig, 'token'), 'utf8');
      writeFileSync(path.join(dataOrig, 'token'), 'stale-wrong-file-token\n', { mode: 0o600 });
      try {
        const unverified = await startBackground({
          dataDir: dataOrig,
          port: String(port),
          host: '127.0.0.1',
          env: { ...process.env, HOME: dir, GATE_TOKEN: 'also-wrong' },
          platform: 'linux',
        });
        expect(unverified.ok).toBe(true);
        expect(unverified.alreadyRunning).toBe(true);
        expect(unverified.loginLink).toBeNull();
      } finally {
        writeFileSync(path.join(dataOrig, 'token'), savedTokenFile, { mode: 0o600 });
      }

      // 3) Pausing Gate (SIGSTOP) makes probeRunningState report 'unresponsive' and aborts start, stop, status, and uninstall consistently!
      process.kill(child.pid!, 'SIGSTOP');
      try {
        const paused = await probeRunningState(dataOrig);
        expect(paused.state).toBe('unresponsive');
        expect(paused.pid).toBe(child.pid);
        const pausedStart = await startBackground({
          dataDir: dataOrig, port: String(port + 1), host: '127.0.0.1',
          env: { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), PATH: '/usr/bin:/bin' },
          platform: 'linux',
        });
        expect(pausedStart.ok).toBe(false);
        expect(pausedStart.unresponsive).toBe(true);
        const pausedStop = await stopInstance(dataOrig, { platform: 'linux' });
        expect(pausedStop.stopped).toBe(false);
        expect(pausedStop.error).toContain('still running but not responding');
        expect(formatStatus({ state: paused.state, pid: paused.pid, dataDir: dataOrig, autostart: { state: 'disabled' } }))
          .toContain(formatUnresponsiveGate({ pid: paused.pid, dataDir: dataOrig }));
        await expect(uninstallGate({
          dataDir: dataOrig,
          env: { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), PATH: '/usr/bin:/bin' },
          platform: 'linux',
          isStandalone: true,
          root: fakeRoot,
          manifestPath: path.join(fakeRoot, 'versions', 'b1', 'standalone.json'),
          binDir: path.join(dir, 'bin'),
          systemdDirs: [path.join(dir, '.config', 'systemd', 'user')],
        })).rejects.toThrow('Nothing was deleted.');
        expect(existsSync(fakeRoot)).toBe(true);
        expect(existsSync(path.join(dataOrig, 'gate.db'))).toBe(true);
      } finally {
        process.kill(child.pid!, 'SIGCONT');
      }
    } finally {
      try { process.kill(child.pid!, 'SIGCONT'); } catch { /* ignore */ }
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  it('recovers cleanly from stale running records after kill -9 (EPERM, recycled own PID, unrelated/hanging port)', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    // Verify executable + entry script matching (never whole-cmdline substring matching):
    // Non-Gate commands mentioning gate / gate.js / server/dist/index.js MUST return false!
    expect(isGateProcessArgv(['ssh', 'gate'])).toBe(false);
    expect(isGateProcessArgv(['tail', '-f', '/home/u/gate/server/dist/index.js'])).toBe(false);
    expect(isGateProcessArgv(['vim', '/home/u/gate/bin/gate.js'])).toBe(false);
    expect(isGateProcessArgv(['code', '/home/u/My Gate/bin/gate.js'])).toBe(false);
    expect(isGateProcessArgv(['/bin/sleep', '30'])).toBe(false);
    expect(isGateProcessArgv(['/usr/bin/node', '-e', 'console.log("bin/gate.js")'])).toBe(false);
    expect(isGateProcessArgv(['/usr/bin/sqlite3', '/tmp/gate/gate.db'])).toBe(false);
    expect(isGateCommandLine('ssh gate')).toBe(false);
    expect(isGateCommandLine('tail -f /home/u/My Gate/server/dist/index.js')).toBe(false);
    expect(isGateCommandLine('vim /home/u/My Gate/bin/gate.js')).toBe(false);
    expect(isGateCommandLine('code /home/u/My Gate/bin/gate.js')).toBe(false);

    // Genuine Gate processes (npm, standalone, direct server/dist/index.js, including paths with spaces) MUST return true!
    expect(isGateProcessArgv(['/home/u/.local/share/gate/bin/gate-runtime', '--smol', '/home/u/.local/share/gate/versions/b1/server/dist/index.js'])).toBe(true);
    expect(isGateProcessArgv(['/Users/me/My Apps/Gate/versions/b1/runtime', '/Users/me/My Apps/Gate/versions/b1/bin/gate.js', '--foreground'])).toBe(true);
    expect(isGateProcessArgv(['/usr/local/bin/node', '/Users/me/My npm/lib/node_modules/@marukohe/gate/bin/gate.js', '--foreground'])).toBe(true);
    expect(isGateProcessArgv(['/opt/tools/bun', '/home/u/My Repo/gate/server/dist/index.js'])).toBe(true);
    expect(isGateCommandLine('/Users/me/My Apps/Gate/bin/gate-runtime --smol /Users/me/My Apps/Gate/versions/b1/server/dist/index.js')).toBe(true);
    expect(isGateCommandLine('/usr/local/bin/node /Users/me/My Apps/gate/bin/gate.js --foreground')).toBe(true);
    expect(isGateCommandLine('/Users/me/My Apps/tools/bun /Users/me/My Apps/gate/server/dist/index.js')).toBe(true);
    expect(isGateCommandLine('/Users/me/My Apps/.local/share/gate/gate --foreground -p 3030')).toBe(true);

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-stale-recovery-'));
    const home = path.join(dir, 'home');
    const dataDir = path.join(home, '.gate');
    const gateEntry = path.join(repoRoot, 'bin', 'gate.js');
    mkdirSync(dataDir, { recursive: true });

    // Start a real Gate, then kill -9 it to produce a genuine stale record + gate.db!
    const probe1 = net.createServer();
    await once(probe1.listen(0, '127.0.0.1'), 'listening');
    const origPort = (probe1.address() as AddressInfo).port;
    probe1.close();

    const victim = spawn(process.execPath, [serverEntry], {
      env: { ...process.env, GATE_DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(origPort), GATE_PREVIEW_PORT: 'off' },
      stdio: 'ignore',
    });
    for (let i = 0; i < 40; i++) {
      if (await inspectRunning(dataDir)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const staleTemplate = JSON.parse(readFileSync(runningRecordPath(dataDir), 'utf8'));
    victim.kill('SIGKILL');
    await once(victim, 'exit');
    // Re-write stale record as if crash/power-loss skipped exit cleanup
    writeFileSync(runningRecordPath(dataDir), JSON.stringify(staleTemplate));

    // Unrelated own process + unrelated HTTP server + silent hanging TCP server
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    const unrelatedHttp = createServer((_req, res) => { res.writeHead(200); res.end('other app'); });
    await once(unrelatedHttp.listen(0, '127.0.0.1'), 'listening');
    const httpPort = (unrelatedHttp.address() as AddressInfo).port;

    const hangingSockets: net.Socket[] = [];
    const hangingTcp = net.createServer((sock) => { hangingSockets.push(sock); /* never responds */ });
    await once(hangingTcp.listen(0, '127.0.0.1'), 'listening');
    const hangPort = (hangingTcp.address() as AddressInfo).port;

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      DBUS_SESSION_BUS_ADDRESS: '',
      XDG_RUNTIME_DIR: '',
      SSH_CONNECTION: '',
      GATE_PREVIEW_PORT: 'off',
    };
    const systemdDirs = [path.join(home, '.config', 'systemd', 'user')];

    try {
      // Case 1: PID recycled by ANOTHER user's process (kill(pid, 0) throws EPERM)
      const epermKill = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
      expect((await probeRunningState(dataDir, { platform: 'linux', killCheck: epermKill })).state).toBe('stopped');
      expect((await probeRunningState(dataDir, { platform: 'darwin', killCheck: epermKill })).state).toBe('stopped');
      const stopEperm = await stopInstance(dataDir, { platform: 'linux', env, probeOptions: { killCheck: epermKill } });
      expect(stopEperm).toEqual({ stopped: false });
      expect(existsSync(runningRecordPath(dataDir))).toBe(false);

      // Case 2: PID recycled by OUR OWN unrelated process + unrelated HTTP server on old port
      writeFileSync(runningRecordPath(dataDir), JSON.stringify({ ...staleTemplate, pid: sleeper.pid, url: `http://127.0.0.1:${httpPort}`, port: httpPort }));
      expect((await probeRunningState(dataDir, { platform: 'linux' })).state).toBe('stopped');
      const stopUnrel = await stopInstance(dataDir, { platform: 'linux', env });
      expect(stopUnrel).toEqual({ stopped: false });
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();

      // Case 3: PID recycled by OUR OWN unrelated process + silent HANGING TCP server on old port
      writeFileSync(runningRecordPath(dataDir), JSON.stringify({ ...staleTemplate, pid: sleeper.pid, url: `http://127.0.0.1:${hangPort}`, port: hangPort }));
      // Linux: gate.db is NOT held by a live Gate process -> stale ('stopped')
      expect((await probeRunningState(dataDir, { platform: 'linux' })).state).toBe('stopped');
      // Non-Linux: PID cmdline is NOT Gate (e.g. `ssh gate` or `tail -f .../server/dist/index.js`) -> stale ('stopped')
      expect((await probeRunningState(dataDir, { platform: 'darwin', readCmdline: async () => 'ssh gate' })).state).toBe('stopped');
      expect((await probeRunningState(dataDir, { platform: 'darwin', readCmdline: async () => 'tail -f /srv/gate/server/dist/index.js' })).state).toBe('stopped');
      // Non-Linux: PID cmdline IS Gate, BUT process started AFTER the running record was written (PID reused!) -> stale ('stopped')
      const futureStart = Date.now() + 60_000;
      expect((await probeRunningState(dataDir, {
        platform: 'darwin',
        readCmdline: async () => '/usr/local/bin/node /opt/gate/bin/gate.js --foreground',
        readStartTimeMs: async () => futureStart,
      })).state).toBe('stopped');
      // Non-Linux: PID cmdline IS Gate AND process started BEFORE record write + hanging HTTP -> 'unresponsive'
      const macHung = await probeRunningState(dataDir, {
        platform: 'darwin',
        readCmdline: async () => '/usr/local/bin/node /opt/gate/bin/gate.js --foreground',
        readStartTimeMs: async () => Date.now() - 10_000,
      });
      expect(macHung.state).toBe('unresponsive');

      // Starting Gate on a free port succeeds even with that stale record + hanging TCP server present!
      const probe2 = net.createServer();
      await once(probe2.listen(0, '127.0.0.1'), 'listening');
      const freePort = (probe2.address() as AddressInfo).port;
      probe2.close();
      const started = await startBackground({
        dataDir, port: String(freePort), host: '127.0.0.1', explicitPort: true, explicitHost: true,
        env, platform: 'linux', isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs,
      });
      expect(started.ok).toBe(true);
      expect((await stopInstance(dataDir, { platform: 'linux', env })).stopped).toBe(true);

      // Re-plant stale record with recycled PID + hanging port -> uninstall succeeds cleanly without blocking!
      writeFileSync(runningRecordPath(dataDir), JSON.stringify({ ...staleTemplate, pid: sleeper.pid, url: `http://127.0.0.1:${hangPort}`, port: hangPort }));
      const fakeRoot = path.join(dir, 'standalone-root');
      writeStandaloneVersionFixture(fakeRoot, 'b1');
      await uninstallGate({
        dataDir, env, platform: 'linux', isStandalone: true,
        root: fakeRoot, manifestPath: path.join(fakeRoot, 'versions', 'b1', 'standalone.json'),
        binDir: path.join(dir, 'bin'), systemdDirs,
      });
      expect(existsSync(fakeRoot)).toBe(false);
      expect(existsSync(path.join(dataDir, 'gate.db'))).toBe(true);
      // Recycled unrelated process is STILL alive!
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
    } finally {
      for (const s of hangingSockets) s.destroy();
      hangingTcp.close();
      unrelatedHttp.closeAllConnections?.();
      unrelatedHttp.close();
      sleeper.kill('SIGKILL');
      await stopInstance(dataDir, { platform: 'linux', env }).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('install.sh behavior', () => {
  it('installs quietly in non-TTY without starting Gate, updates bashrc+profile, and cleans up on SIGINT', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-installsh-'));
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const installSh = path.join(repoRoot, 'packaging', 'install.sh');

    // Create a tiny valid fake release tarball
    const stage = path.join(dir, 'stage');
    mkdirSync(path.join(stage, 'bin'), { recursive: true });
    writeFileSync(path.join(stage, 'runtime'), '#!/bin/sh\necho "9.9.9"\n', { mode: 0o755 });
    chmodSync(path.join(stage, 'runtime'), 0o755);
    writeFileSync(path.join(stage, 'bin', 'gate.js'), '// stub\n');
    const archive = path.join(dir, 'gate-bun-linux-x64.tar.gz');
    const tarRes = spawnSync('tar', ['-czf', archive, '-C', stage, 'runtime', 'bin'], { encoding: 'utf8' });
    expect(tarRes.status).toBe(0);

    const { createHash } = await import('node:crypto');
    const archiveBuf = readFileSync(archive);
    const sha = createHash('sha256').update(archiveBuf).digest('hex');

    let stallArchive = false;
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/missing/')) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url?.endsWith('.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '9.9.9', sha256: sha }));
        return;
      }
      if (req.url?.endsWith('.tar.gz')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(archiveBuf.length) });
        if (stallArchive) {
          res.write(archiveBuf.subarray(0, 64));
          // Hold open until client interrupts
          return;
        }
        res.end(archiveBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const home = path.join(dir, 'home');
      mkdirSync(home, { recursive: true });
      const env = {
        HOME: home,
        SHELL: '/bin/bash',
        PATH: '/usr/local/bin:/usr/bin:/bin',
        GATE_RELEASE_BASE: base,
      };

      // 1) Fresh non-TTY install: does NOT auto-start, shows copyable full command
      const r1 = await execFileAsync('/bin/sh', [installSh], { env, encoding: 'utf8', timeout: 15_000 });
      expect(r1.stdout).toBe(`Installed Gate 9.9.9\n\nStart it with:\n  ${path.join(home, '.local', 'bin', 'gate')}\n`);
      expect(r1.stderr).toBe('');
      expect(readFileSync(path.join(home, '.bashrc'), 'utf8')).toContain('.local/bin');
      expect(readFileSync(path.join(home, '.profile'), 'utf8')).toContain('.local/bin');

      // 2) Repeat install when PATH includes ~/.local/bin: says already installed + next step
      const r2 = await execFileAsync('/bin/sh', [installSh], {
        env: { ...env, PATH: `${path.join(home, '.local', 'bin')}:${env.PATH}` },
        encoding: 'utf8', timeout: 15_000,
      });
      expect(r2.stdout).toBe('Gate 9.9.9 is already installed.\n\nStart it with:\n  gate\n');

      // 2b) Updating from an older version without post-install.js falls back safely (never blind `gate stop && gate`)
      const prevVerDir = path.join(home, '.local', 'share', 'gate', 'versions', readFileSync(path.join(home, '.local', 'share', 'gate', 'current'), 'utf8').trim());
      writeFileSync(path.join(prevVerDir, 'runtime'), '#!/bin/sh\necho "9.9.8"\n', { mode: 0o755 });
      chmodSync(path.join(prevVerDir, 'runtime'), 0o755);
      const rUp = await execFileAsync('/bin/sh', [installSh], {
        env: { ...env, PATH: `${path.join(home, '.local', 'bin')}:${env.PATH}` },
        encoding: 'utf8', timeout: 15_000,
      });
      expect(rUp.stdout).toBe(`Updated to Gate 9.9.9\n\n${RESTART_GENERIC_HINT}\n`);

      // 2c) Download failure prints friendly two-line message and leaves no build.* files behind
      const homeFail = path.join(dir, 'home-fail');
      mkdirSync(homeFail, { recursive: true });
      let failErr: { code?: number; stderr?: string } | null = null;
      try {
        await execFileAsync('/bin/sh', [installSh], {
          env: { ...env, HOME: homeFail, GATE_RELEASE_BASE: `${base}/missing` },
          encoding: 'utf8',
          timeout: 15_000,
        });
      } catch (err) {
        failErr = err as { code?: number; stderr?: string };
      }
      expect(failErr).not.toBeNull();
      expect(failErr?.code).not.toBe(0);
      expect(failErr?.stderr).toContain('The download stopped.\nCheck your connection, then run the command again.');
      const failVersionsDir = path.join(homeFail, '.local', 'share', 'gate', 'versions');
      const failLeftover = existsSync(failVersionsDir) ? spawnSync('ls', ['-A', failVersionsDir], { encoding: 'utf8' }).stdout.trim() : '';
      expect(failLeftover).toBe('');

      // 2d) Install and update in a HOME containing spaces quotes the copyable command so /bin/sh runs it cleanly
      const spaceHome = path.join(dir, 'home with space');
      mkdirSync(spaceHome, { recursive: true });
      const spaceEnv = { ...env, HOME: spaceHome };
      const rSpace = await execFileAsync('/bin/sh', [installSh], { env: spaceEnv, encoding: 'utf8', timeout: 15_000 });
      const spaceGateBin = path.join(spaceHome, '.local', 'bin', 'gate');
      expect(rSpace.stdout).toBe(`Installed Gate 9.9.9\n\nStart it with:\n  '${spaceGateBin}'\n`);
      const printedStartCmd = rSpace.stdout.split('\n')[3].trim();
      const runPrinted = await execFileAsync('/bin/sh', ['-c', `${printedStartCmd} --version`], { env: spaceEnv, encoding: 'utf8', timeout: 10_000 });
      expect(runPrinted.stdout.trim()).toBe('9.9.9');

      // Update inside spaced HOME without post-install.js falls back safely without blind restart command
      const spaceVerDir = path.join(spaceHome, '.local', 'share', 'gate', 'versions', readFileSync(path.join(spaceHome, '.local', 'share', 'gate', 'current'), 'utf8').trim());
      writeFileSync(path.join(spaceVerDir, 'runtime'), '#!/bin/sh\necho "9.9.8"\n', { mode: 0o755 });
      chmodSync(path.join(spaceVerDir, 'runtime'), 0o755);
      const rSpaceUp = await execFileAsync('/bin/sh', [installSh], { env: spaceEnv, encoding: 'utf8', timeout: 15_000 });
      expect(rSpaceUp.stdout).toBe(`Updated to Gate 9.9.9\n\n${RESTART_GENERIC_HINT}\n`);

      // 3) Interrupted download cleans up build.* directory completely
      stallArchive = true;
      const home2 = path.join(dir, 'home2');
      mkdirSync(home2, { recursive: true });
      const child = spawn('/bin/sh', [installSh], {
        env: { ...env, HOME: home2 },
        stdio: 'pipe',
        detached: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      process.kill(-child.pid!, 'SIGINT');
      await once(child, 'exit');
      const versionsDir = path.join(home2, '.local', 'share', 'gate', 'versions');
      const leftover = existsSync(versionsDir) ? spawnSync('ls', ['-A', versionsDir], { encoding: 'utf8' }).stdout.trim() : '';
      expect(leftover).toBe('');
    } finally {
      server.closeAllConnections?.();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('Background start, login link, conflict, and safe stop integration', () => {
  it('starts in background, prints #token link without leaking token to gate.log, handles port mismatch, and stops cleanly', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-bg-e2e-'));
    const home = path.join(dir, 'home');
    const dataDir = path.join(home, '.gate');
    mkdirSync(home, { recursive: true });

    // Pick a free ephemeral port
    const probe = net.createServer();
    await once(probe.listen(0, '127.0.0.1'), 'listening');
    const port = (probe.address() as AddressInfo).port;
    probe.close();

    // Ensure systemd is unavailable in this isolated test env (detached background path)
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      DBUS_SESSION_BUS_ADDRESS: '',
      XDG_RUNTIME_DIR: '',
      SSH_CONNECTION: '',
      GATE_PREVIEW_PORT: 'off',
    };
    const gateEntry = path.join(repoRoot, 'bin', 'gate.js');

    try {
      const started = await startBackground({
        dataDir,
        port: String(port),
        host: '127.0.0.1',
        explicitPort: true,
        explicitHost: true,
        env,
        platform: 'linux',
        isStandalone: false,
        execPath: process.execPath,
        gateEntry,
        systemdDirs: [path.join(home, '.config', 'systemd', 'user')],
      });
      expect(started.ok).toBe(true);
      expect(started.alreadyRunning).toBe(false);
      const token = readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
      expect(started.loginLink).toBe(`http://localhost:${port}/#token=${token}`);

      // Token must NEVER appear in gate.log!
      const logContent = readFileSync(path.join(dataDir, 'gate.log'), 'utf8');
      expect(logContent).not.toContain(token);

      // Re-invoking for same dataDir returns the running instance's login link
      const again = await startBackground({
        dataDir,
        port: String(port),
        host: '127.0.0.1',
        explicitPort: false,
        explicitHost: false,
        env,
        platform: 'linux',
        isStandalone: false,
        execPath: process.execPath,
        gateEntry,
        systemdDirs: [path.join(home, '.config', 'systemd', 'user')],
      });
      expect(again.ok).toBe(true);
      expect(again.alreadyRunning).toBe(true);
      expect(again.loginLink).toBe(`http://localhost:${port}/#token=${token}`);

      // Requesting a conflicting explicit port for the same dataDir reports conflict
      const conflict = await startBackground({
        dataDir,
        port: String(port + 1),
        host: '127.0.0.1',
        explicitPort: true,
        explicitHost: false,
        env,
        platform: 'linux',
        isStandalone: false,
        execPath: process.execPath,
        gateEntry,
        systemdDirs: [path.join(home, '.config', 'systemd', 'user')],
      });
      expect(conflict.ok).toBe(false);
      expect(conflict.conflict).toBe(true);

      // Stop cleanly
      const stopped = await stopInstance(dataDir, { env, platform: 'linux' });
      expect(stopped.stopped).toBe(true);

      // Stopping again reports not running
      const stoppedAgain = await stopInstance(dataDir, { env, platform: 'linux' });
      expect(stoppedAgain.stopped).toBe(false);
    } finally {
      await stopInstance(dataDir, { env, platform: 'linux' }).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('Port conflict handling in foreground mode', () => {
  it('prints a friendly port-in-use message without stack trace when port is busy', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const blocker = net.createServer();
    await once(blocker.listen(0, '127.0.0.1'), 'listening');
    const busyPort = (blocker.address() as AddressInfo).port;
    const dataDir = mkdtempSync(joinPath(tmpdir(), 'gate-busy-port-'));
    try {
      const r = spawnSync(process.execPath, [path.join(repoRoot, 'bin', 'gate.js'), '--foreground', '-h', '127.0.0.1', '-p', String(busyPort), '-d', dataDir], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`Port ${busyPort} is already in use by another program.\nChoose another port:\n  gate -p ${busyPort + 1}`);
      expect(r.stderr).not.toContain('emitListenErrorNextTick');
      expect(r.stderr).not.toContain('node:events');
    } finally {
      blocker.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Network detection, SSH link presentation, and confirmed v4 CLI copy', () => {
  const token = 'Yk3vQ8mTz1rLw7uXc5Hn2Ea9bJd4Sf6KpG0qRtVyWxM';

  it('picks only the default-route private IPv4 and skips virtual/VPN interfaces and WSL', () => {
    const linuxRoute = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
      'docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
      'wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0',
      'eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    ].join('\n');
    expect(parseLinuxDefaultRouteInterface(linuxRoute)).toBe('eth0');
    expect(parseDarwinDefaultRouteInterface('   route to: default\n  interface: en0\n')).toBe('en0');
    expect(parseWindowsDefaultRouteIp([
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.44     35',
      '          0.0.0.0          0.0.0.0      10.0.0.1        10.0.0.5         90',
    ].join('\n'))).toBe('192.168.1.44');

    expect(isVirtualOrVpnInterface('docker0')).toBe(true);
    expect(isVirtualOrVpnInterface('br-1234abcd')).toBe(true);
    expect(isVirtualOrVpnInterface('wg0')).toBe(true);
    expect(isVirtualOrVpnInterface('tailscale0')).toBe(true);
    expect(isVirtualOrVpnInterface('utun3')).toBe(true);
    expect(isVirtualOrVpnInterface('virbr0')).toBe(true);
    expect(isVirtualOrVpnInterface('eth0')).toBe(false);
    expect(isVirtualOrVpnInterface('en0')).toBe(false);

    expect(isRfc1918Ipv4('192.168.1.10')).toBe(true);
    expect(isRfc1918Ipv4('10.20.30.40')).toBe(true);
    expect(isRfc1918Ipv4('172.16.0.5')).toBe(true);
    expect(isRfc1918Ipv4('172.31.255.254')).toBe(true);
    expect(isRfc1918Ipv4('172.32.0.1')).toBe(false);
    expect(isRfc1918Ipv4('169.254.1.10')).toBe(false);
    expect(isRfc1918Ipv4('203.0.113.8')).toBe(false);

    expect(isLanAddress('192.168.1.10')).toBe(true);
    expect(isLanAddress('169.254.10.20')).toBe(true);
    expect(isLanAddress('fd12:3456::1')).toBe(true);
    expect(isLanAddress('fe80::1%eth0')).toBe(true);
    expect(isLanAddress('127.0.0.1')).toBe(false);
    expect(isLanAddress('203.0.113.8')).toBe(false);

    const interfaces = {
      lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
      docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
      wg0: [{ family: 'IPv4', internal: false, address: '10.66.0.2' }],
      eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' }],
      eth1: [{ family: 'IPv4', internal: false, address: '203.0.113.8' }],
    };

    expect(detectLanIpv4({ platform: 'linux', env: {}, osRelease: '6.8.0-generic', interfaces, defaultIface: 'eth0' })).toBe('192.168.1.10');
    // Default route on VPN/Docker -> null (never fall back to random other interface)
    expect(detectLanIpv4({ platform: 'linux', env: {}, osRelease: '6.8.0-generic', interfaces, defaultIface: 'wg0' })).toBeNull();
    expect(detectLanIpv4({ platform: 'linux', env: {}, osRelease: '6.8.0-generic', interfaces, defaultIface: 'docker0' })).toBeNull();
    // Public-only default route -> null
    expect(detectLanIpv4({ platform: 'linux', env: {}, osRelease: '6.8.0-generic', interfaces, defaultIface: 'eth1' })).toBeNull();
    // WSL -> always null
    expect(isWsl({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, osRelease: '6.8.0' })).toBe(true);
    expect(isWsl({ platform: 'linux', env: {}, osRelease: '5.15.153.1-microsoft-standard-WSL2' })).toBe(true);
    expect(detectLanIpv4({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, osRelease: '6.8.0', interfaces, defaultIface: 'eth0' })).toBeNull();
    expect(detectLanIpv4({ platform: 'linux', env: {}, osRelease: '5.15.153.1-microsoft-standard-WSL2', interfaces, defaultIface: 'eth0' })).toBeNull();
    // Windows default route
    expect(detectLanIpv4({
      platform: 'win32',
      env: {},
      interfaces: {
        'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.25.0.1' }],
        'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.44' }],
      },
      windowsRouteOutput: '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.44     35',
    })).toBe('192.168.1.44');
  });

  it('resolves local, loopback-only, specific-host, public-host, SSH LAN, and SSH remote/NAT presentations', () => {
    // 1. Local 0.0.0.0 with private LAN IPv4 -> two links
    const both = resolveLinkPresentation({ host: '0.0.0.0', port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    expect(both).toEqual({
      mode: 'local-both',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: `http://192.168.1.10:3030/#token=${token}`,
      loopbackOnly: false,
    });

    // 2. Local 0.0.0.0 without private LAN IPv4 -> single localhost link, no loopback hint
    const single = resolveLinkPresentation({ host: '0.0.0.0', port: 3030, token, env: {}, lanIp: null });
    expect(single).toEqual({
      mode: 'local-only',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // 3. Local -h 127.0.0.1 -> single localhost link WITH loopbackOnly hint
    const loopback = resolveLinkPresentation({ host: '127.0.0.1', port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    expect(loopback).toEqual({
      mode: 'local-only',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: true,
    });

    // 4. Local -h <specific private IP> -> only that IP, no localhost
    const specific = resolveLinkPresentation({ host: '192.168.1.50', port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    expect(specific).toEqual({
      mode: 'specific-host',
      primaryLink: `http://192.168.1.50:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // 5. Local -h <public IP> -> NEVER include #token= on a public IP
    const specificPub = resolveLinkPresentation({ host: '203.0.113.8', port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    expect(specificPub.mode).toBe('specific-public');
    expect(specificPub.primaryLink).toBe('http://203.0.113.8:3030');
    expect(specificPub.primaryLink).not.toContain('#token=');

    // 6. SSH on same LAN: IPv4 on 0.0.0.0 -> ssh-lan; IPv6 on 0.0.0.0 (IPv4-only!) -> ssh-far; IPv6 on :: -> ssh-lan
    const sshLan = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: '192.168.1.5 52431 192.168.1.10 22', USER: 'dev' },
    });
    expect(sshLan).toEqual({
      mode: 'ssh-lan',
      primaryLink: `http://192.168.1.10:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // 0.0.0.0 only listens on IPv4 -> IPv6 LAN SSH MUST fall back to ssh-far with unbracketed IPv6 SSH host!
    const sshV6OnV4Wildcard = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: 'fd00::2 52431 fd00::10 22', USER: 'dev' },
    });
    expect(sshV6OnV4Wildcard).toEqual({
      mode: 'ssh-far',
      sshCommand: 'ssh -L 3030:localhost:3030 dev@fd00::10',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // :: listens on IPv6 -> IPv6 LAN SSH uses direct ssh-lan link
    const sshLanV6 = resolveLinkPresentation({
      host: '::', port: 3030, token,
      env: { SSH_CONNECTION: 'fd00::2 52431 fd00::10 22', USER: 'dev' },
    });
    expect(sshLanV6.mode).toBe('ssh-lan');
    expect(sshLanV6.primaryLink).toBe(`http://[fd00::10]:3030/#token=${token}`);

    // Remote public IPv6 SSH target MUST NOT have square brackets (OpenSSH rejects user@[ipv6])
    const sshFarV6 = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: '2001:db8::2 52431 2001:db8::10 2222', USER: 'dev' },
    });
    expect(sshFarV6).toEqual({
      mode: 'ssh-far',
      sshCommand: 'ssh -p 2222 -L 3030:localhost:3030 dev@2001:db8::10',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // Unknown listen host (legacy running record) -> local-only without LAN link locally; ssh-far over LAN SSH
    const unknownLocal = resolveLinkPresentation({ host: null, port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    expect(unknownLocal).toEqual({
      mode: 'local-only',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });
    const unknownSshLan = resolveLinkPresentation({
      host: null, port: 3030, token,
      env: { SSH_CONNECTION: '192.168.1.5 52431 192.168.1.10 22', USER: 'dev' },
    });
    expect(unknownSshLan.mode).toBe('ssh-far');
    expect(unknownSshLan.sshCommand).toBe('ssh -L 3030:localhost:3030 dev@192.168.1.10');

    // 7. SSH remote public server -> ssh-far with ssh -L and localhost link
    const sshFar = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: '198.51.100.7 51000 203.0.113.8 22', USER: 'dev' },
    });
    expect(sshFar).toEqual({
      mode: 'ssh-far',
      sshCommand: 'ssh -L 3030:localhost:3030 dev@203.0.113.8',
      primaryLink: `http://localhost:3030/#token=${token}`,
      secondaryLink: null,
      loopbackOnly: false,
    });

    // 8. SSH cloud NAT (public client, private server IP) + custom SSH port + custom Gate port
    const sshNat = resolveLinkPresentation({
      host: '0.0.0.0', port: 7777, token,
      env: { SSH_CONNECTION: '198.51.100.7 51000 10.0.0.12 2222', USER: 'ubuntu' },
    });
    expect(sshNat.mode).toBe('ssh-far');
    expect(sshNat.sshCommand).toBe('ssh -p 2222 -L 7777:localhost:7777 ubuntu@<this server>');
    expect(sshNat.primaryLink).toBe(`http://localhost:7777/#token=${token}`);

    // 9. SSH LAN with -h 127.0.0.1 -> ssh-far (cannot reach directly from client)
    const sshLoopback = resolveLinkPresentation({
      host: '127.0.0.1', port: 3030, token,
      env: { SSH_CONNECTION: '192.168.1.5 52431 192.168.1.10 22', USER: 'dev' },
    });
    expect(sshLoopback.mode).toBe('ssh-far');
    expect(sshLoopback.sshCommand).toBe('ssh -L 3030:localhost:3030 dev@192.168.1.10');

    // 10. Malformed SSH_CONNECTION falls back cleanly to local
    expect(parseSshConnection({ SSH_CONNECTION: 'broken' })).toBeNull();
    const fallbackLocal = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: 'broken' },
      lanIp: '192.168.1.10',
    });
    expect(fallbackLocal.mode).toBe('local-both');
  });

  it('formats all confirmed v4 CLI screens verbatim and respects ANSI color vs NO_COLOR/non-TTY', () => {
    expect(HELP_TEXT).toContain('Address to listen on (default: 0.0.0.0, use 127.0.0.1 for this computer only)');

    expect(supportsColor({ stdoutIsTTY: true, env: {} })).toBe(true);
    expect(supportsColor({ stdoutIsTTY: false, env: {} })).toBe(false);
    expect(supportsColor({ stdoutIsTTY: true, env: { NO_COLOR: '1' } })).toBe(false);
    expect(supportsColor({ stdoutIsTTY: true, env: { NO_COLOR: '' } })).toBe(true);
    expect(supportsColor({ stdoutIsTTY: true, env: { TERM: 'dumb' } })).toBe(false);

    const bothPres = resolveLinkPresentation({ host: '0.0.0.0', port: 3030, token, env: {}, lanIp: '192.168.1.10' });

    // running (boot) - plain text matches pub/term.js verbatim
    const runningBoot = formatStarted({
      presentation: bothPres,
      autostart: { state: 'enabled', scope: 'boot' },
      color: false,
    });
    expect(runningBoot).toBe([
      'Open this link to sign in:',
      `http://localhost:3030/#token=${token}`,
      '',
      'On your phone or another computer in this network:',
      `http://192.168.1.10:3030/#token=${token}`,
      '',
      'Keep these links private. Anyone with one can control your servers.',
      '',
      'Gate runs in the background and starts with this computer.',
      '  gate stop            stop Gate',
      '  gate autostart off   turn off autostart',
    ].join('\n'));
    expect(runningBoot).not.toMatch(/systemd|LaunchAgent|Data directory/);

    // running (color enabled) uses blue+underline links and dim descriptions
    const runningColor = formatStarted({
      presentation: bothPres,
      autostart: { state: 'enabled', scope: 'boot' },
      color: true,
    });
    expect(runningColor).toContain(`\x1b[34;4mhttp://localhost:3030/#token=${token}\x1b[0m`);
    expect(runningColor).toContain(`\x1b[34;4mhttp://192.168.1.10:3030/#token=${token}\x1b[0m`);
    expect(runningColor).toContain('\x1b[2mstop Gate\x1b[0m');
    expect(runningColor).toContain('\x1b[2mturn off autostart\x1b[0m');

    // running (login scope)
    const runningLogin = formatStarted({
      presentation: bothPres,
      autostart: { state: 'enabled', scope: 'login' },
      color: false,
    });
    expect(runningLogin).toContain('Gate runs in the background and starts when you log in to this computer.');

    // running (disabled)
    const runningDisabled = formatStarted({
      presentation: bothPres,
      autostart: { state: 'disabled' },
      color: false,
    });
    expect(runningDisabled).toContain('Gate runs in the background.\n  gate stop            stop Gate\n  gate autostart on    turn on autostart');

    // running (unsupported)
    const runningUnsupported = formatStarted({
      presentation: bothPres,
      autostart: { state: 'unsupported' },
      color: false,
    });
    expect(runningUnsupported).toContain("Gate runs in the background.\nIt can't start with this computer. After a restart, run gate again.\n  gate stop            stop Gate");

    // running (external)
    const runningExternal = formatStarted({
      presentation: bothPres,
      autostart: { state: 'external', service: 'gate-custom.service' },
      color: false,
    });
    expect(runningExternal).toContain('Gate runs in the background. gate-custom.service starts it.');
    expect(runningExternal).not.toContain('gate autostart');

    // already running
    const already = formatAlreadyRunningTty({ presentation: bothPres, color: false });
    expect(already.endsWith('\n\nGate is already running.')).toBe(true);

    // local (-h 127.0.0.1) on Unix and PowerShell, and also on already running
    const localPres = resolveLinkPresentation({ host: '127.0.0.1', port: 3030, token, env: {}, lanIp: '192.168.1.10' });
    const localUnix = formatLinkBlock(localPres, { color: false, platform: 'linux' });
    expect(localUnix).toBe([
      'Open this link to sign in:',
      `http://localhost:3030/#token=${token}`,
      '',
      'Keep it private. Anyone with it can control your servers.',
      '',
      'Only this computer can open Gate. To allow other devices:',
      '  gate stop && gate -h 0.0.0.0',
    ].join('\n'));
    const localWin = formatLinkBlock(localPres, { color: false, platform: 'win32' });
    expect(localWin).toContain('  gate stop; gate -h 0.0.0.0');
    const localAlready = formatAlreadyRunningTty({ presentation: localPres, color: false, platform: 'linux' });
    expect(localAlready).toContain('Only this computer can open Gate. To allow other devices:');
    expect(localAlready.endsWith('\n\nGate is already running.')).toBe(true);

    // ssh-far verbatim match
    const farPres = resolveLinkPresentation({
      host: '0.0.0.0', port: 3030, token,
      env: { SSH_CONNECTION: '198.51.100.7 51000 203.0.113.8 22', USER: 'dev' },
    });
    expect(formatLinkBlock(farPres, { color: false })).toBe([
      'This machine is remote. On your own computer:',
      '',
      '1. Run this and leave it open',
      '  ssh -L 3030:localhost:3030 dev@203.0.113.8',
      '',
      '2. Open this link:',
      `http://localhost:3030/#token=${token}`,
      '',
      'Keep it private. Anyone with it can control your servers.',
    ].join('\n'));

    // stop screens
    expect(formatStopped(false, { color: false })).toBe('Gate is not running.');
    expect(formatStopped(true, { autostart: { state: 'disabled' }, color: false })).toBe('Gate stopped.');
    expect(formatStopped(true, { autostart: { state: 'enabled', scope: 'boot' }, color: false })).toBe([
      'Gate stopped. It starts again with this computer.',
      '  gate                 start it now',
      '  gate autostart off   turn off autostart',
    ].join('\n'));
    expect(formatStopped(true, { autostart: { state: 'enabled', scope: 'login' }, color: false })).toContain(
      'Gate stopped. It starts again when you log in to this computer.',
    );

    // autostart off/on screens
    expect(formatAutostartUpdated({ enabled: false, scope: 'boot', stillRunning: true, color: false })).toBe([
      'Gate no longer starts with this computer.',
      'It is still running now.',
      '  gate autostart on    turn it back on',
      '  gate stop            stop Gate',
    ].join('\n'));
    expect(formatAutostartUpdated({ enabled: false, scope: 'login', stillRunning: false, color: false })).toBe([
      'Gate no longer starts when you log in to this computer.',
      '  gate autostart on    turn it back on',
    ].join('\n'));
    expect(formatAutostartUpdated({ enabled: true, info: { state: 'enabled', scope: 'boot' }, color: false })).toBe([
      'Gate starts with this computer.',
      '  gate autostart off   turn it off',
    ].join('\n'));
    expect(formatAutostartUpdated({ enabled: true, info: { state: 'enabled', scope: 'login' }, color: false })).toBe([
      'Gate starts when you log in to this computer.',
      '  gate autostart off   turn it off',
    ].join('\n'));
    expect(formatAutostartUpdated({ enabled: true, info: { state: 'unsupported' }, color: false })).toBe(
      "Gate can't start with this computer. After a restart, run gate again.",
    );

    // portbusy, start failed, updated
    expect(formatPortInUse(3030)).toBe('Port 3030 is already in use by another program.\nChoose another port:\n  gate -p 3031');
    expect(formatStartFailed({ reason: 'Could not bind', logFile: '/home/u/.gate/gate.log' })).toBe(
      'Gate did not start.\nCould not bind\nDetails: /home/u/.gate/gate.log',
    );
    expect(formatUpdated('1.11.0', { platform: 'linux', restart: { kind: 'restart-default' } }))
      .toBe('Updated to Gate 1.11.0\n\nRestart it with:\n  gate stop && gate');
    expect(formatUpdated('1.11.0', { platform: 'win32', restart: { kind: 'restart-default' } }))
      .toBe('Updated to Gate 1.11.0\n\nRestart it with:\n  gate stop; gate');
    expect(formatUpdated('2.0.0', { platform: 'linux', restart: { kind: 'not-running', dataDir: null } }))
      .toBe('Updated to Gate 2.0.0\n\nStart it with:\n  gate');
    expect(formatUpdated('2.0.0', {
      platform: 'linux',
      restart: { kind: 'restart-explicit', dataDir: '/tmp/my gate', port: 51405, host: '127.0.0.2' },
    })).toBe("Updated to Gate 2.0.0\n\nRestart it with:\n  gate stop -d '/tmp/my gate' && gate -p 51405 -h 127.0.0.2 -d '/tmp/my gate'");
    expect(formatUpdated('2.0.0', {
      platform: 'win32',
      restart: { kind: 'restart-explicit', dataDir: 'C:\\Users\\Alice Smith\\gate data', port: 51405, host: '127.0.0.2' },
    })).toBe("Updated to Gate 2.0.0\n\nRestart it with:\n  gate stop -d 'C:\\Users\\Alice Smith\\gate data'; gate -p 51405 -h 127.0.0.2 -d 'C:\\Users\\Alice Smith\\gate data'");
    expect(formatUpdated('2.0.0', { platform: 'linux', restart: { kind: 'external-service', service: 'gate-source-3030.service' } }))
      .toBe('Updated to Gate 2.0.0\n\nGate is managed by gate-source-3030.service. Restart it through that service to use the new version.');
    expect(formatUpdated('2.0.0', { platform: 'linux' }))
      .toBe(`Updated to Gate 2.0.0\n\n${RESTART_GENERIC_HINT}`);
    expect(formatInstallOutcome({ status: 'already', version: '2.0.0', cmd: 'gate', restart: { kind: 'restart-explicit', dataDir: '/tmp/c', port: 51405, host: '127.0.0.2' } }))
      .toBe('Gate 2.0.0 is already installed.\n\nGate is already running.');
  });

  it('remembers chosen listen address (-h 127.0.0.1) across stop and restart', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const serverEntry = path.join(repoRoot, 'server', 'dist', 'index.js');
    if (!existsSync(serverEntry)) return;

    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-host-persist-'));
    const home = path.join(dir, 'home');
    const dataDir = path.join(home, '.gate');
    mkdirSync(home, { recursive: true });

    const probe = net.createServer();
    await once(probe.listen(0, '127.0.0.1'), 'listening');
    const port = (probe.address() as AddressInfo).port;
    probe.close();

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      DBUS_SESSION_BUS_ADDRESS: '',
      XDG_RUNTIME_DIR: '',
      SSH_CONNECTION: '',
      GATE_PREVIEW_PORT: 'off',
    };
    const gateEntry = path.join(repoRoot, 'bin', 'gate.js');
    const systemdDirs = [path.join(home, '.config', 'systemd', 'user')];

    try {
      const first = await startBackground({
        dataDir, port: String(port), host: '127.0.0.1', explicitPort: true, explicitHost: true,
        env, platform: 'linux', isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs, lanIp: '192.168.1.10',
      });
      expect(first.ok).toBe(true);
      expect(first.presentation?.mode).toBe('local-only');
      expect(first.presentation?.loopbackOnly).toBe(true);
      expect(readCliState(dataDir).host).toBe('127.0.0.1');

      const again = await startBackground({
        dataDir, port: String(port), host: '0.0.0.0', explicitPort: false, explicitHost: false,
        env, platform: 'linux', isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs, lanIp: '192.168.1.10',
      });
      expect(again.ok).toBe(true);
      expect(again.alreadyRunning).toBe(true);
      expect(again.presentation?.loopbackOnly).toBe(true);

      await stopInstance(dataDir, { env, platform: 'linux' });

      // Restart using saved cli-state (as bin/gate.js does when -h is omitted)
      const saved = readCliState(dataDir);
      expect(saved.host).toBe('127.0.0.1');
      const restarted = await startBackground({
        dataDir, port: saved.port, host: saved.host, explicitPort: false, explicitHost: false,
        env, platform: 'linux', isStandalone: false, execPath: process.execPath, gateEntry, systemdDirs, lanIp: '192.168.1.10',
      });
      expect(restarted.ok).toBe(true);
      expect(restarted.presentation?.loopbackOnly).toBe(true);
    } finally {
      await stopInstance(dataDir, { env, platform: 'linux' }).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('Windows uninstall cmd.exe invocation and autostart CommandLine recognition', () => {
  it('passes verbatim cmd.exe /d /s /c arguments for Windows standalone uninstall, including paths with spaces', async () => {
    const winRoot = 'C:\\Users\\Alice Smith\\AppData\\Local\\Gate';
    const inv = windowsUninstallInvocation(winRoot, {
      removeFiles: [`${winRoot}\\gate.cmd`, `${winRoot}\\current`],
      removeVersionDirs: [`${winRoot}\\versions\\build.1`],
      removeBinDir: false,
      removeVersionsDir: true,
      removeRootDir: true,
      kept: [],
    });

    expect(inv.command).toBe('cmd.exe');
    expect(inv.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(inv.options).toEqual({
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });

    // Simulate cmd.exe /s /c: strips the single outermost quote pair verbatim (no \" escaping)
    const cmdArg = inv.args[3];
    expect(cmdArg.startsWith('"')).toBe(true);
    expect(cmdArg.endsWith('"')).toBe(true);
    expect(cmdArg).not.toContain('\\"');
    const inner = cmdArg.slice(1, -1);
    expect(inner).toContain(`del /f /q "${winRoot}\\gate.cmd" 2>nul`);
    expect(inner).toContain(`del /f /q "${winRoot}\\current" 2>nul`);
    expect(inner).toContain(`rmdir /s /q "${winRoot}\\versions\\build.1" 2>nul`);
    expect(inner).toContain(`rmdir "${winRoot}\\versions" 2>nul`);
    expect(inner).toContain(`rmdir "${winRoot}" 2>nul`);

    // End-to-end check through uninstallGate(platform: 'win32') with a directory containing spaces
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate win uninstall '));
    try {
      const home = path.join(dir, 'Alice Smith');
      const root = path.join(home, 'AppData', 'Local', 'Gate');
      const dataDir = path.join(home, '.gate');
      mkdirSync(dataDir, { recursive: true });
      writeStandaloneVersionFixture(root, 'build.1');
      writeFileSync(path.join(root, 'gate.cmd'), '@echo off\n');

      const spawned: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
      let unrefCalled = false;
      await uninstallGate({
        dataDir,
        env: { USERPROFILE: home, PATH: '' },
        platform: 'win32',
        isStandalone: true,
        root,
        manifestPath: path.join(root, 'versions', 'build.1', 'standalone.json'),
        stopFn: async () => ({ stopped: false }),
        runCmd: async () => ({ stdout: '', stderr: '' }),
        spawnCmd: (cmd: string, args: string[], opts: Record<string, unknown>) => {
          spawned.push({ cmd, args, opts });
          return { unref() { unrefCalled = true; } };
        },
      });

      expect(spawned).toHaveLength(1);
      expect(spawned[0].cmd).toBe('cmd.exe');
      expect(spawned[0].args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(spawned[0].opts.windowsVerbatimArguments).toBe(true);
      expect(spawned[0].args[3]).toContain(`del /f /q "${path.join(root, 'gate.cmd')}" 2>nul`);
      expect(spawned[0].args[3]).toContain(`rmdir /s /q "${path.join(root, 'versions', 'build.1')}" 2>nul`);
      expect(spawned[0].args[3]).not.toContain('\\"');
      expect(unrefCalled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognizes quoted Windows autostart command lines generated by renderWindowsVbs and keeps hung Gate unresponsive', async () => {
    // Helper: extract the command executed inside cmd.exe /c "..." from renderWindowsVbs output
    const extractVbsInnerCmd = (vbs: string) => {
      const m = vbs.match(/shell\.Run "(.+)", 0, False/);
      expect(m).not.toBeNull();
      const unescapedVbs = m![1].replace(/""/g, '"');
      const cmdMatch = unescapedVbs.match(/^cmd\.exe \/c "(.+) >> "[^"]+" 2>&1"$/);
      expect(cmdMatch).not.toBeNull();
      return cmdMatch![1];
    };

    const winData = 'C:\\Users\\Alice Smith\\.gate';
    const winRoot = 'C:\\Users\\Alice Smith\\AppData\\Local\\Gate';

    // 1) Standalone Windows autostart VBS (gate.cmd + every arg quoted)
    const standaloneSpec = launchCommand({
      port: '3030',
      host: '0.0.0.0',
      dataDir: winData,
      platform: 'win32',
      isStandalone: true,
      root: winRoot,
    });
    const standaloneVbs = renderWindowsVbs({ ...standaloneSpec, dataDir: winData });
    const gateCmdLine = extractVbsInnerCmd(standaloneVbs);
    // Exact command line produced by gate.cmd when it forwards %* to runtime.exe + bin\gate.js
    const argTail = gateCmdLine.replace(/^"[^"]+gate\.cmd"\s+/, '');
    const runtimeGateLine = `"${winRoot}\\versions\\build.1\\runtime.exe" "${winRoot}\\versions\\build.1\\bin\\gate.js" ${argTail}`;
    const runtimeServerLine = `"${winRoot}\\versions\\build.1\\runtime.exe" "${winRoot}\\versions\\build.1\\server\\dist\\index.js"`;

    expect(isGateCommandLine(gateCmdLine)).toBe(true);
    expect(isGateCommandLine(runtimeGateLine)).toBe(true);
    expect(isGateCommandLine(runtimeServerLine)).toBe(true);

    // 2) npm Windows autostart VBS (node.exe + bin\gate.js + every arg quoted, spaces in both paths)
    const npmSpec = launchCommand({
      port: '3030',
      host: '0.0.0.0',
      dataDir: winData,
      platform: 'win32',
      isStandalone: false,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      gateEntry: 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\node_modules\\@marukohe\\gate\\bin\\gate.js',
    });
    const npmVbs = renderWindowsVbs({ ...npmSpec, dataDir: winData });
    const npmNodeLine = extractVbsInnerCmd(npmVbs);
    expect(npmNodeLine).toContain('"--foreground" "-p" "3030"');
    expect(isGateCommandLine(npmNodeLine)).toBe(true);

    // 3) Unrelated Windows quoted command lines MUST still be rejected
    expect(isGateCommandLine('"C:\\Windows\\System32\\OpenSSH\\ssh.exe" "gate"')).toBe(false);
    expect(isGateCommandLine('"C:\\Program Files\\nodejs\\node.exe" "-e" "console.log(\'bin/gate.js\')"')).toBe(false);
    expect(isGateCommandLine('"C:\\Program Files\\Git\\usr\\bin\\tail.exe" "-f" "C:\\Users\\Alice Smith\\gate\\server\\dist\\index.js"')).toBe(false);
    expect(isGateCommandLine('"C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\VS Code\\Code.exe" "C:\\Users\\Alice Smith\\gate\\bin\\gate.js"')).toBe(false);

    // 4) probeRunningState on win32 with a hung TCP socket treats a Windows autostart Gate as 'unresponsive', not 'stopped'
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-win-probe-'));
    const sockets: net.Socket[] = [];
    const hangingTcp = net.createServer((sock) => { sockets.push(sock); });
    await once(hangingTcp.listen(0, '127.0.0.1'), 'listening');
    const hangPort = (hangingTcp.address() as AddressInfo).port;
    try {
      writeFileSync(runningRecordPath(dir), JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${hangPort}`,
        port: hangPort,
        host: '0.0.0.0',
        key: 'c'.repeat(64),
      }));

      const hungStandalone = await probeRunningState(dir, {
        platform: 'win32',
        readCmdline: async () => runtimeGateLine,
        readStartTimeMs: async () => Date.now() - 10_000,
      });
      expect(hungStandalone.state).toBe('unresponsive');

      const hungNpm = await probeRunningState(dir, {
        platform: 'win32',
        readCmdline: async () => npmNodeLine,
        readStartTimeMs: async () => Date.now() - 10_000,
      });
      expect(hungNpm.state).toBe('unresponsive');

      const unrelated = await probeRunningState(dir, {
        platform: 'win32',
        readCmdline: async () => '"C:\\Windows\\System32\\OpenSSH\\ssh.exe" "gate"',
        readStartTimeMs: async () => Date.now() - 10_000,
      });
      expect(unrelated.state).toBe('stopped');
    } finally {
      for (const s of sockets) s.destroy();
      hangingTcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards install.ps1 against session-closing exit statements and ensures -UseBasicParsing on Invoke-WebRequest', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const ps1 = readFileSync(path.join(repoRoot, 'packaging', 'install.ps1'), 'utf8');

    // Strip full-line comments and here-strings (gate.cmd template), then verify no `exit` command appears
    // because install.ps1 is invoked via `irm ... | iex` where `exit` closes the user's PowerShell window.
    const withoutHereStrings = ps1.replace(/@'[\s\S]*?\r?\n'@/g, '').replace(/@"[\s\S]*?\r?\n"@/g, '');
    const codeLines = withoutHereStrings
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, '').replace(/'[^']*'/g, "''").replace(/"(?:`[\s\S]|[^"])*"/g, '""'));
    for (const line of codeLines) {
      expect(line).not.toMatch(/(?:^|[;{|&(\s])exit(?:\s|$|;|\})/i);
    }

    // Download failures must throw the confirmed two-line message (keeping iex window open while returning non-zero under -File)
    expect(ps1).toContain("$msgDlFailed1 = 'The download stopped.'");
    expect(ps1).toContain("$msgDlFailed2 = 'Check your connection, then run the command again.'");
    expect(ps1).toContain('throw "$msgDlFailed1`n$msgDlFailed2"');

    // Every Invoke-WebRequest call must pass -UseBasicParsing to avoid Windows PowerShell 5.1 security prompts
    const webReqLines = ps1.split(/\r?\n/).filter((l) => /\bInvoke-WebRequest\b/i.test(l));
    expect(webReqLines.length).toBeGreaterThanOrEqual(3);
    for (const line of webReqLines) {
      expect(line).toMatch(/-UseBasicParsing\b/);
    }
  });
});

describe('Legacy non-default host preservation and safe post-update restart advice', () => {
  it('preserves verified non-default addresses (e.g. 127.0.0.2) from legacy standalone-running.json for gate, status, and SSH', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-legacy-explicit-host-'));
    const key = 'd'.repeat(64);
    const server = createServer((req, res) => {
      const challenge = req.headers['x-gate-challenge'];
      if (req.url === '/api/auth') {
        if (typeof challenge === 'string') {
          const proof = createHmac('sha256', key).update(challenge).digest('hex');
          res.setHeader('X-Gate-Proof', proof);
        }
        const ok = req.headers.authorization === 'Bearer token-127002';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authenticated: ok }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await once(server.listen(0, '127.0.0.2'), 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const home = path.join(dir, 'home');
      const dataDir = path.join(home, '.gate');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(path.join(dataDir, 'token'), 'token-127002\n', { mode: 0o600 });
      // Legacy 1.10.8 record: NO `host` field, explicit verified `url` on 127.0.0.2
      writeFileSync(runningRecordPath(dataDir), JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.2:${port}`,
        key,
      }));

      const info = await inspectRunning(dataDir);
      expect(info).not.toBeNull();
      expect(info.host).toBe('127.0.0.2');
      expect(info.port).toBe(port);
      expect(displayUrl(info.host, info.port)).toBe(`http://127.0.0.2:${port}`);

      // Local `gate` gives reachable http://127.0.0.2:<port>/#token=... (NOT localhost, NOT stripped of token!)
      const localRes = await startBackground({
        dataDir, port: String(port), host: '0.0.0.0', explicitPort: false, explicitHost: false,
        env: { HOME: home, SSH_CONNECTION: '' }, platform: 'linux', lanIp: '192.168.1.10',
      });
      expect(localRes.ok).toBe(true);
      expect(localRes.alreadyRunning).toBe(true);
      expect(localRes.url).toBe(`http://127.0.0.2:${port}`);
      expect(localRes.presentation?.mode).toBe('specific-host');
      expect(localRes.presentation?.primaryLink).toBe(`http://127.0.0.2:${port}/#token=token-127002`);

      // Over SSH, forwards directly to 127.0.0.2:<port> (NOT localhost:<port>!)
      const sshRes = await startBackground({
        dataDir, port: String(port), host: '0.0.0.0', explicitPort: false, explicitHost: false,
        env: { HOME: home, USER: 'dev', SSH_CONNECTION: '192.168.1.5 52431 192.168.1.10 22' },
        platform: 'linux',
      });
      expect(sshRes.ok).toBe(true);
      expect(sshRes.presentation?.mode).toBe('ssh-far');
      expect(sshRes.presentation?.sshCommand).toBe(`ssh -L ${port}:127.0.0.2:${port} dev@192.168.1.10`);

      // `gate status` reports http://127.0.0.2:<port>
      const repoRoot = path.resolve(import.meta.dirname, '../../..');
      const statusOut = await execFileAsync(process.execPath, [path.join(repoRoot, 'bin', 'gate.js'), 'status', '-d', dataDir], {
        env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: '/usr/bin:/bin' },
        encoding: 'utf8', timeout: 10_000,
      });
      expect(statusOut.stdout).toContain(`Gate is running on http://127.0.0.2:${port}`);
    } finally {
      server.closeAllConnections?.();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('chooses accurate post-update restart advice across stopped, default, custom -d/-p/-h, legacy, external, and uncertain states', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'gate-update-advice-'));
    const key = 'e'.repeat(64);
    const makeMockServer = async (bindHost: string) => {
      const srv = createServer((req, res) => {
        const challenge = req.headers['x-gate-challenge'];
        if (req.url === '/api/auth') {
          if (typeof challenge === 'string') {
            res.setHeader('X-Gate-Proof', createHmac('sha256', key).update(challenge).digest('hex'));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ authenticated: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await once(srv.listen(0, bindHost), 'listening');
      return { srv, port: (srv.address() as AddressInfo).port };
    };

    const s1 = await makeMockServer('127.0.0.1');
    const s2 = await makeMockServer('127.0.0.2');
    try {
      const home = path.join(dir, 'home');
      const defaultDir = path.join(home, '.gate');
      const customDir = path.join(dir, 'custom data dir');
      const systemdDir = path.join(home, '.config', 'systemd', 'user');
      mkdirSync(defaultDir, { recursive: true });
      mkdirSync(customDir, { recursive: true });
      mkdirSync(systemdDir, { recursive: true });
      const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: '/usr/bin:/bin' };

      // 1) Nothing running -> Start it with: gate
      const stopped = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [] }),
      });
      expect(stopped).toEqual({ kind: 'not-running', dataDir: null });

      // 2) Process scan failed (uncertain) -> generic safe advice
      const uncertain = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: false, processes: [] }),
      });
      expect(uncertain).toEqual({ kind: 'restart-generic' });

      // 3) Default dir running with confirmed host='0.0.0.0' and port=3030 (mocked via record + port=3030)
      writeFileSync(runningRecordPath(defaultDir), JSON.stringify({
        pid: process.pid, url: `http://127.0.0.1:${s1.port}`, host: '0.0.0.0', port: 3030, key,
      }));
      const defRunning = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [{ pid: process.pid, dataDir: defaultDir }] }),
      });
      expect(defRunning).toEqual({ kind: 'restart-default' });

      // 4) Legacy 1.10.8 record in default dir with 127.0.0.1 (host omitted -> null) -> generic safe advice (never drop -h!)
      writeFileSync(runningRecordPath(defaultDir), JSON.stringify({
        pid: process.pid, url: `http://127.0.0.1:${s1.port}`, key,
      }));
      const legacyAmbiguous = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [{ pid: process.pid, dataDir: defaultDir }] }),
      });
      expect(legacyAmbiguous).toEqual({ kind: 'restart-generic' });
      rmSync(runningRecordPath(defaultDir));

      // 5) Custom -d with spaces running on 127.0.0.2 WITHOUT GATE_DATA_DIR set -> explicit quoted command with -d, -p, -h
      writeFileSync(runningRecordPath(customDir), JSON.stringify({
        pid: process.pid, url: `http://127.0.0.2:${s2.port}`, key,
      }));
      const customExplicit = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [{ pid: process.pid, dataDir: customDir }] }),
      });
      expect(customExplicit).toEqual({
        kind: 'restart-explicit',
        dataDir: customDir,
        port: s2.port,
        host: '127.0.0.2',
      });
      expect(formatUpdated('2.0.0', { platform: 'linux', restart: customExplicit }))
        .toBe(`Updated to Gate 2.0.0\n\nRestart it with:\n  gate stop -d '${customDir}' && gate -p ${s2.port} -h 127.0.0.2 -d '${customDir}'`);

      // 6) Custom -d running legacy 1.10.8 (127.0.0.1, unknown host) WITHOUT GATE_DATA_DIR -> generic safe advice (never `gate stop && gate` or `Start it with: gate`!)
      writeFileSync(runningRecordPath(customDir), JSON.stringify({
        pid: process.pid, url: `http://127.0.0.1:${s1.port}`, key,
      }));
      const customLegacy = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [{ pid: process.pid, dataDir: customDir }] }),
      });
      expect(customLegacy).toEqual({ kind: 'restart-generic' });
      rmSync(runningRecordPath(customDir));

      // 7) External service managing defaultDir -> external-service advice
      writeFileSync(path.join(systemdDir, 'gate-source-3030.service'), `[Service]\nEnvironment="GATE_DATA_DIR=${defaultDir}"\nExecStart=/opt/bun /srv/gate/server/dist/index.js\n`);
      writeFileSync(runningRecordPath(defaultDir), JSON.stringify({
        pid: process.pid, url: `http://127.0.0.1:${s1.port}`, host: '0.0.0.0', port: 3030, key,
      }));
      const extAdvice = await inspectUpdateRestartState({
        env, platform: 'linux', isStandalone: true, root: path.join(home, '.local', 'share', 'gate'),
        systemdDirs: [systemdDir],
        findOwnedFn: async () => ({ ok: true, processes: [] }),
      });
      expect(extAdvice).toEqual({ kind: 'external-service', service: 'gate-source-3030.service' });
    } finally {
      s1.srv.closeAllConnections?.();
      s1.srv.close();
      s2.srv.closeAllConnections?.();
      s2.srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function joinPath(...parts: string[]) {
  return path.join(...parts);
}
