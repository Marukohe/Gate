import { parseArgs } from 'node:util';
import { inspectUpdateRestartState } from './lifecycle.js';
import { formatInstallOutcome } from './messages.js';
import { installRoot } from './standalone.js';

const { values } = parseArgs({
  options: {
    status: { type: 'string', default: 'installed' },
    version: { type: 'string', default: '' },
    cmd: { type: 'string', default: 'gate' },
    root: { type: 'string', default: '' },
  },
  strict: true,
});

const restart = await inspectUpdateRestartState({
  isStandalone: true,
  root: values.root || installRoot,
});

console.log(formatInstallOutcome({
  status: values.status,
  version: values.version,
  cmd: values.cmd || 'gate',
  restart,
}));
