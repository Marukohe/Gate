import type { SessionTarget } from '@/lib/attention';

export type AppRoute = SessionTarget | { draft: string } | { team: string } | null;

export function parseRoute(hash = location.hash): AppRoute {
  const parts = hash.slice(1).split('/');
  try {
    if (parts[0] === 'new' && parts.length === 2) return { draft: decodeURIComponent(parts[1]) };
    if (parts[0] === 'team' && parts.length === 2 && parts[1]) return { team: decodeURIComponent(parts[1]) };
    if (parts[0] === 'session' && parts.length === 3) return { serverId: decodeURIComponent(parts[1]), threadId: decodeURIComponent(parts[2]) };
  } catch { /* Ignore malformed routes. */ }
  return null;
}
