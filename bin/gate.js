#!/usr/bin/env node

import { parseArgs } from 'node:util';
import path from 'node:path';
import { installedVersion, installPrefix, update } from './update.js';
import { serve } from './serve.js';
import { inspectRunning, probeRunningState } from './standalone.js';
import {
  defaultDataDir,
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
  readCliState,
} from './autostart.js';
import {
  displayUrl,
  shouldRunForeground,
  startBackground,
  stopInstance,
  uninstallGate,
} from './lifecycle.js';
import {
  HELP_TEXT,
  formatAlreadyRunningConflict,
  formatAlreadyRunningNoToken,
  formatAlreadyRunningPlain,
  formatAlreadyRunningTty,
  formatAutostartLine,
  formatAutostartUpdated,
  formatDataDirInUse,
  formatExternalManagedConflict,
  formatPortInUse,
  formatStartFailed,
  formatStarted,
  formatStatus,
  formatStopFailed,
  formatStopped,
  formatUninstallResult,
  formatUnresponsiveGate,
} from './messages.js';

let values;
let positionals;
try {
  ({ values, positionals } = parseArgs({
    options: {
      port: { type: 'string', short: 'p' },
      host: { type: 'string', short: 'h' },
      'data-dir': { type: 'string', short: 'd' },
      foreground: { type: 'boolean', short: 'f', default: false },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (error) {
  console.error(error.message);
  console.error('\n' + HELP_TEXT);
  process.exit(1);
}

if (values['data-dir']) process.env.GATE_DATA_DIR = values['data-dir'];
const dataDir = path.resolve(values['data-dir'] || defaultDataDir());

if (values.help) {
  console.log(HELP_TEXT);
  process.exit(0);
}

if (values.version) {
  console.log(installedVersion());
  process.exit(0);
}

const command = positionals[0];

if (command === 'update') {
  try {
    await update();
  } catch (error) {
    console.error(`Gate update failed: ${error.message}`);
    process.exitCode = 1;
  }
} else if (command === 'stop') {
  const result = await stopInstance(dataDir);
  if (result.error) {
    console.error(formatStopFailed(result.error));
    process.exitCode = 1;
  } else {
    const autostart = result.stopped ? await getAutostartStatus(dataDir) : undefined;
    console.log(formatStopped(result.stopped, { autostart }));
  }
} else if (command === 'status') {
  const probed = await probeRunningState(dataDir);
  const autostart = await getAutostartStatus(dataDir);
  console.log(formatStatus({
    state: probed.state,
    url: probed.state === 'running' ? displayUrl(probed.info.host, probed.info.port) : '',
    pid: probed.state === 'unresponsive' || probed.state === 'holder' ? probed.pid : undefined,
    externalRunning: probed.state === 'stopped' && autostart.state === 'external' && autostart.active ? autostart.service : null,
    dataDir,
    autostart,
  }));
} else if (command === 'autostart') {
  const action = positionals[1];
  if (!action || action === 'status') {
    const info = await getAutostartStatus(dataDir);
    console.log(formatAutostartLine(info));
  } else if (action === 'on' || action === 'enable') {
    const running = await inspectRunning(dataDir);
    const saved = readCliState(dataDir);
    const port = values.port || (running ? String(running.port) : saved.port) || process.env.PORT || '3030';
    // Legacy running records have running.host === null; never substitute 127.0.0.1 for an unknown host.
    const host = values.host || running?.host || saved.host || process.env.HOST || '0.0.0.0';
    const info = await enableAutostart({ dataDir, port, host });
    console.log(formatAutostartUpdated({ enabled: true, info }));
    if (info.state === 'unsupported') process.exitCode = 1;
  } else if (action === 'off' || action === 'disable') {
    const before = await getAutostartStatus(dataDir);
    const running = await inspectRunning(dataDir);
    if (before.state !== 'external') {
      await disableAutostart(dataDir);
    }
    const scope = before.scope ?? (process.platform === 'linux' ? 'boot' : 'login');
    console.log(formatAutostartUpdated({ enabled: false, info: before, scope, stillRunning: Boolean(running) }));
  } else {
    console.error('Usage: gate autostart [on|off]');
    process.exitCode = 1;
  }
} else if (command === 'uninstall') {
  if (positionals.length > 1) {
    console.error(`Unknown argument for uninstall: ${positionals.slice(1).join(' ')}`);
    process.exitCode = 1;
  } else {
    try {
      const result = await uninstallGate({ dataDir });
      console.log(formatUninstallResult(result));
    } catch (error) {
      console.error(`Gate uninstall failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
} else if (command) {
  console.error(`Unknown command: ${command}\n`);
  console.error(HELP_TEXT);
  process.exitCode = 1;
} else {
  const explicitPort = values.port !== undefined;
  const explicitHost = values.host !== undefined;
  const saved = readCliState(dataDir);
  const port = values.port || process.env.PORT || saved.port || '3030';
  const host = values.host || process.env.HOST || saved.host || '0.0.0.0';

  const foreground = shouldRunForeground({ foreground: Boolean(values.foreground) });

  if (!foreground) {
    const result = await startBackground({
      dataDir,
      port,
      host,
      explicitPort,
      explicitHost,
    });
    if (!result.ok) {
      if (result.conflict) console.error(formatAlreadyRunningConflict(result));
      else if (result.unresponsive) console.error(formatUnresponsiveGate(result));
      else if (result.externalManaged) console.error(formatExternalManagedConflict(result));
      else if (result.dataDirInUse) console.error(formatDataDirInUse(result));
      else if (result.portInUse) console.error(formatPortInUse(result.port));
      else console.error(formatStartFailed(result));
      process.exitCode = 1;
    } else if (result.alreadyRunning) {
      if (result.presentation) console.log('\n' + formatAlreadyRunningTty({ presentation: result.presentation }));
      else console.log(formatAlreadyRunningNoToken(result.url));
    } else {
      if (result.presentation) console.log('\n' + formatStarted({ presentation: result.presentation, autostart: result.autostart }));
      else console.log(formatAlreadyRunningNoToken(result.url));
    }
  } else {
    process.env.PORT = String(port);
    process.env.HOST = String(host);
    process.env.GATE_DATA_DIR = dataDir;

    let prefix;
    try { prefix = installPrefix(); } catch { /* Source and local installations can still run Gate. */ }
    const probed = await probeRunningState(dataDir);
    if (probed.state === 'running') {
      console.log(formatAlreadyRunningPlain(probed.info.url));
    } else if (probed.state === 'unresponsive') {
      console.error(formatUnresponsiveGate({ pid: probed.pid, dataDir }));
      process.exitCode = 1;
    } else if (probed.state === 'holder') {
      console.error(formatDataDirInUse({ pid: probed.pid, dataDir }));
      process.exitCode = 1;
    } else if (process.env.GATE_ACCOUNT === '1' || process.env.GATE_SOCKET) {
      await import(new URL('../server/dist/index.js', import.meta.url).href);
    } else {
      serve(prefix);
    }
  }
}
