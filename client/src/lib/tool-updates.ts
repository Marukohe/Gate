import type { ServerGroup } from '@/lib/server-groups';
import type { ToolJob } from '@shared/types';

export interface ToolUpdateItem {
  key: string;
  accountId: string;
  serverKey: string;
  serverName: string;
  gatewayName?: string;
  username: string;
  toolId: string;
  toolName: string;
  version: string;
  latest: string;
  busy: boolean;
  skipped: boolean;
  job?: ToolJob;
}

export const toolUpdateKey = (accountId: string, toolId: string) => `${accountId}:${toolId}`;

export function isToolJobActive(job?: ToolJob) {
  return !!job && job.phase !== 'done' && job.phase !== 'failed';
}

export function collectToolUpdates(groups: ServerGroup[], skipped: Record<string, string>): ToolUpdateItem[] {
  const items: ToolUpdateItem[] = [];
  for (const group of groups) {
    for (const account of group.accounts) {
      if (account.state === 'error' || !account.installableTools?.length) continue;
      for (const tool of account.installableTools) {
        const hasUpdate = !!tool.version && !!tool.latest && tool.latest !== tool.version;
        const activeJob = isToolJobActive(tool.job) || tool.job?.phase === 'failed';
        if (!hasUpdate && !activeJob) continue;
        // Only surface passive update alerts for tools connected on this server (still show active jobs).
        const matchingConnections = group.connections.filter(
          (connection) => (connection.tool || 'codex') === tool.id && connection.username === account.username,
        );
        if (!matchingConnections.length && !activeJob) continue;
        const busy = matchingConnections.some((connection) =>
          connection.sessions.some((session) => session.state === 'running' || session.state === 'waiting'));
        const key = toolUpdateKey(account.id, tool.id);
        const latest = tool.latest ?? tool.version ?? '';
        items.push({
          key,
          accountId: account.id,
          serverKey: group.key,
          serverName: group.name,
          gatewayName: group.gatewayName,
          username: account.username,
          toolId: tool.id,
          toolName: tool.name,
          version: tool.version ?? '',
          latest,
          busy,
          skipped: hasUpdate && skipped[key] === latest,
          job: tool.job,
        });
      }
    }
  }
  return items;
}

export function serverToolUpdates(group: ServerGroup, skipped: Record<string, string>): ToolUpdateItem[] {
  return collectToolUpdates([group], skipped).filter((item) => !item.skipped && !!item.version && !!item.latest && item.latest !== item.version);
}
