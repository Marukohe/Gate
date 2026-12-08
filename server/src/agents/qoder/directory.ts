import { readFile } from 'node:fs/promises';
import type { AcpRpc } from '../acp/rpc.js';

const bundle = new URL('../../../dist/qoder/session-directory.mjs', import.meta.url);
const marker = 'gate-qoder-directory:';

export async function lookupQoderDirectory(rpc: Pick<AcpRpc, 'runTool'>, sessionId: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const stdin = await readFile(bundle, 'utf8');
  const output = await rpc.runTool(['--input-type=module', '-', sessionId], 8_000,
    { executable: 'node', stdin, useToolDirectory: false })
    .catch(() => rpc.runTool(['run', '-', sessionId], 8_000, { executable: 'bun', stdin, useToolDirectory: false }));
  const line = output.split('\n').find(entry => entry.startsWith(marker));
  if (!line) return;
  const cwd: unknown = JSON.parse(line.slice(marker.length));
  if (typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 4096 && !/[\0\r\n]/.test(cwd)) return cwd;
}
