import { labels } from '@/lib/session';
import type { ServerSession } from '@/lib/server-groups';
import { ToolTag } from './ToolTag';

export function SessionLink({ session, selected, stale, source, onOpen }: {
  session: ServerSession; selected: boolean; stale: boolean; source?: string; onOpen: (session: ServerSession) => void;
}) {
  const status = stale ? 'Unknown' : labels[session.state];
  const label = `${session.name} ${status} · ${session.toolName}${source ? ` · ${source}` : ''}`;
  // An open ring for an idle conversation, as in the status filters, so the ones that need you or run stand out.
  const tone = stale ? 'unknown' : session.state === 'idle' || session.state === 'saved' ? 'none' : session.state;
  return <button type="button" aria-current={selected ? 'page' : undefined} aria-label={label}
    title={source ? label : `${session.name} · ${status}`} className="monitor-session"
    onClick={() => onOpen(session)}>
    <span className="glyph-slot" aria-hidden="true"><span className={`monitor-dot monitor-${tone}`} /></span>
    <span className="min-w-0 flex-1 truncate">{session.name}</span>
    <span className="session-tool"><ToolTag name={session.toolName} title={[session.toolName, session.username, session.toolNote].filter(Boolean).join(' · ')} /></span>
  </button>;
}
