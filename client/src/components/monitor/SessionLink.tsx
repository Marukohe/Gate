import { labels } from '@/lib/session';
import type { ServerSession } from '@/lib/server-groups';
import { ToolTag } from './ToolTag';

export function SessionLink({ session, selected, stale, source, onOpen }: {
  session: ServerSession; selected: boolean; stale: boolean; source?: string; onOpen: (session: ServerSession) => void;
}) {
  const status = stale ? 'Unknown' : labels[session.state];
  const label = `${session.name} ${status} · ${session.toolName}${source ? ` · ${source}` : ''}`;
  // An idle conversation has no dot, so the ones that need you or run stand out. Its state stays in the label.
  const quiet = !stale && (session.state === 'idle' || session.state === 'saved');
  return <button type="button" aria-current={selected ? 'page' : undefined} aria-label={label}
    title={source ? label : `${session.name} · ${status}`} className="monitor-session"
    onClick={() => onOpen(session)}>
    <span className="glyph-slot" aria-hidden="true">{!quiet && <span className={`monitor-dot monitor-${stale ? 'unknown' : session.state}`} />}</span>
    <span className="min-w-0 flex-1 truncate">{session.name}</span>
    <span className="session-tool"><ToolTag name={session.toolName} title={[session.toolName, session.username, session.toolNote].filter(Boolean).join(' · ')} /></span>
  </button>;
}
