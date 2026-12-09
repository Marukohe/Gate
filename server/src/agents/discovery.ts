import type { Database } from '../db.js';
import { execRemote, connectSsh, type ConnectionSettings } from '../ssh.js';
import { resolveTools } from './executable.js';
import type { AgentService } from './service.js';
import { log } from '../logger.js';
import type { ToolDefinition } from '../types.js';

export async function discoverTools(settings: ConnectionSettings, tools: ToolDefinition[], onPlatform?: (platform: string) => void) {
  const ssh = await connectSsh(settings, AbortSignal.timeout(25_000));
  try {
    if (onPlatform) onPlatform(await execRemote(ssh, 'uname -s').catch(() => ''));
    const found = await resolveTools(ssh, tools.map(({ executable }) => executable));
    return tools.filter(({ executable }) => found.has(executable)).map(({ id }) => id);
  } finally {
    ssh.end();
  }
}

export function startToolDiscovery(db: Database, agents: Pick<AgentService, 'tools' | 'sync'>, discover = discoverTools) {
  const tools = agents.tools();
  db.queueNewToolDiscovery(tools.map(({ id }) => id));
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function scan() {
    try {
      await Promise.all(db.pendingSshDiscovery().map(async (account) => {
        // A failed SSH probe stays pending, including across Gate restarts.
        const detected = await discover(account, tools).catch(() => null);
        if (stopped || !detected) return;
        const executables = new Map(tools.filter((tool) => detected.includes(tool.id)).map((tool) => [tool.id, tool.executable]));
        if (db.completeSshDiscovery(account, executables)) {
          agents.sync(db.agentServers());
        }
      }));
    } catch (error) {
      log.error('Could not save discovered tools', { error: (error as Error).message });
    }
    if (!stopped && db.pendingSshDiscovery().length) {
      retry = setTimeout(() => void scan(), 30_000);
      retry.unref();
    }
  }
  void scan();
  return () => { stopped = true; clearTimeout(retry); };
}
