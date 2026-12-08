import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getSessionInfo } from '@qoder-ai/qoder-agent-sdk';

// The owning SSH account runs this bundled SDK lookup over stdin.
const id = process.argv[2];
if (id && /^[A-Za-z0-9_-]{1,128}$/.test(id)) {
  const session = await getSessionInfo(id).catch(() => undefined);
  const cwd = session?.cwd;
  if (session?.sessionId === id && cwd && isAbsolute(cwd) && !/[\0\r\n]/.test(cwd)) {
    const config = process.env.QODER_CONFIG_DIR || join(process.env.QODER_CLI_HOME || homedir(), '.qoder');
    const fromStorage = relative(resolve(config, 'projects'), cwd);
    // The SDK can return the transcript's storage folder as a fallback.
    const outsideStorage = fromStorage === '..' || fromStorage.startsWith('..' + sep);
    if (outsideStorage && (await stat(cwd).catch(() => undefined))?.isDirectory()) {
      console.log('gate-qoder-directory:' + JSON.stringify(cwd));
    }
  }
}
