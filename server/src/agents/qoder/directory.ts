import { posix } from 'node:path';
import type { AcpRpc } from '../acp/rpc.js';

const marker = 'gate-qoder-state:';

// Locate only this session's state file. Conversation history stays behind Qoder's ACP interface.
const locateState = 'root="${QODER_CONFIG_DIR:-${QODER_CLI_HOME:-$HOME}/.qoder}/projects"\n' + `
case "$root" in /*) ;; *) root="$PWD/$root" ;; esac
for state in "$root"/*/"$1"/state.json; do
  if [ -f "$state" ]; then
    printf 'gate-qoder-state:%s\\n' "$state"
  fi
done`;

export async function lookupQoderDirectory(rpc: Pick<AcpRpc, 'runTool' | 'readFile' | 'request'>, sessionId: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const output = await rpc.runTool(['-c', locateState, 'qoder-session-state', sessionId], 5_000,
    { executable: '/bin/sh', stdin: '', useToolDirectory: false });
  const states = output.split('\n').filter(line => line.startsWith(marker)).map(line => line.slice(marker.length))
    .filter(path => path.startsWith('/') && path.endsWith(`/${sessionId}/state.json`) && !/[\0\r]/.test(path));
  const deadline = Date.now() + 8_000;
  for (const path of states.slice(0, 4)) {
    if (Date.now() >= deadline) return;
    const file = await rpc.readFile(path, 64 * 1024).catch(() => undefined);
    if (!file) continue;
    let state: { sessionId?: unknown; workspaceDirectories?: unknown } | null;
    try { state = JSON.parse(file.toString('utf8')); } catch { continue; }
    if (state?.sessionId !== sessionId || !Array.isArray(state.workspaceDirectories)) continue;
    const storage = posix.dirname(posix.dirname(posix.dirname(path)));
    for (const cwd of state.workspaceDirectories.slice(0, 8)) {
      if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.length > 4096 || /[\0\r\n]/.test(cwd)) continue;
      const relative = posix.relative(storage, cwd);
      if (relative !== '..' && !relative.startsWith('../')) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const result = await rpc.request<{ sessions?: { sessionId: string }[] }>('session/list', { cwd },
        Math.min(remaining, 3_000)).catch(() => undefined);
      if (result?.sessions?.some(row => row.sessionId === sessionId)) return cwd;
    }
  }
}
