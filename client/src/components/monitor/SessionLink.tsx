import { labels } from '@/lib/session';
import type { ServerSession } from '@/lib/server-groups';
import { ToolTag } from './ToolTag';

export function SessionLink({ session, selected, stale, source, onOpen }: {
  session: ServerSession; selected: boolean; stale: boolean; source?: string; onOpen: (session: ServerSession) => void;
}) {
  const status = stale ? 'Unknown' : labels[session.state];
  const label = `${session.name} ${status} · ${session.toolName}${source ? ` · ${source}` : ''}`;
  return <button type="button" aria-current={selected ? 'page' : undefined} aria-label={label}
    title={source ? label : `${session.name} · ${status}`} className="monitor-session min-w-0 flex-1"
    onClick={() => onOpen(session)}>
    <span className={`monitor-dot monitor-${stale ? 'unknown' : session.state}`} aria-hidden="true" />
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs">{session.name}</span>
        {source && <span className="block truncate text-[10px] text-muted-foreground">{source}</span>}
      </span>
      <ToolTag name={session.toolName} title={[session.toolName, session.username, session.toolNote].filter(Boolean).join(' · ')} />
    </span>
  </button>;
}
