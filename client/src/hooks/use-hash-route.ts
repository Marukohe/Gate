import type { SessionTarget } from '@/lib/attention';

/** `fromTeam` is the team page that a session was opened from. `lead` is the conversation that starts a new team. */
export type AppRoute = SessionTarget & { fromTeam?: string } | { draft: string } | { team: string; lead?: SessionTarget } | null;

export function parseRoute(hash = location.hash): AppRoute {
  const parts = hash.slice(1).split('/');
  try {
    if (parts[0] === 'new' && parts.length === 2) return { draft: decodeURIComponent(parts[1]) };
    if (parts[0] === 'team' && parts.length === 2 && parts[1]) return { team: decodeURIComponent(parts[1]) };
    if (parts[0] === 'team' && parts[1] === 'new' && parts.length === 4) return { team: 'new', lead: { serverId: decodeURIComponent(parts[2]), threadId: decodeURIComponent(parts[3]) } };
    if (parts[0] === 'session' && parts.length === 3) {
      const fromTeam = (history.state as { fromTeam?: unknown } | null)?.fromTeam;
      return { serverId: decodeURIComponent(parts[1]), threadId: decodeURIComponent(parts[2]), ...(typeof fromTeam === 'string' && { fromTeam }) };
    }
  } catch { /* Ignore malformed routes. */ }
  return null;
}
