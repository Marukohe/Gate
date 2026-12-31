import type { Item, MonitorServer, ToolInventory, ToolStatus } from '@shared/types';
import { api } from '@/lib/api';
import { toolName } from '@/lib/server-groups';

/** Gate marks a failure caused by a missing sign-in. Never guess it from the text: an older Gate does not mark it. */
export const signedOut = (value: unknown) => (value as { errorCode?: unknown } | null | undefined)?.errorCode === 'signed_out';

const failure = (item: Item) => item.text.replace(/^Turn failed: /, '');

/** Claude Code also reports a missing sign-in as an answer of its own. The notice after it says the same and keeps it behind Details. */
export function withoutSignInEchoes(items: Item[]) {
  const echo = (item: Item, next?: Item) => item.kind === 'assistant' && next?.kind === 'notice' && signedOut(next) &&
    (next.id === `error-${item.id.replace(/:\d+$/, '')}` || item.text.trim() === failure(next).trim());
  return items.some((item, i) => echo(item, items[i + 1])) ? items.filter((item, i) => !echo(item, items[i + 1])) : items;
}

/** Only a tool that needs a sign-in and certainly has none keeps a message from being sent. */
export const mustSignIn = (status?: ToolStatus) => status?.loginRequired === true && status.signedIn === false;

/** A conversation can be prepared with this connection, even when its tool still waits for a sign-in. */
export const canStart = (connection: MonitorServer) => connection.state === 'connected' || signedOut(connection);

/** The SSH account whose Gate opens the sign-in window for the tool of this connection. */
export function loginAccount(connection: MonitorServer | undefined, servers: MonitorServer[], owner?: string) {
  if (!connection?.tool) return;
  const accounts = servers.filter((server) => server.tool === 'ssh' && server.installableTools?.some((tool) => tool.id === connection.tool));
  return accounts.find((account) => account.id === owner) ?? accounts.find((account) => account.host === connection.host &&
    account.port === connection.port && account.username === connection.username && account.gatewayId === connection.gatewayId);
}

export const toolNames = (connections: MonitorServer[]) =>
  new Intl.ListFormat('en', { type: 'conjunction' }).format([...new Set(connections.map(toolName))]);

/** The sign-in states of one account's tools, without looking for updates. Read once when it matters, never while polling. */
export const readLogins = (accountId: string, signal?: AbortSignal) =>
  api<ToolInventory>(`/servers/${encodeURIComponent(accountId)}/ai-tools?login=1`, { signal }).then((result) => result.tools as ToolStatus[]);
