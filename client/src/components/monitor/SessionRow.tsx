import { memo, useState } from 'react';
import { Archive, Ellipsis, Pin, PinOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { useTouch } from '@/hooks/use-touch';
import { post } from '@/lib/api';
import { sameSession, type ServerSession } from '@/lib/server-groups';
import { useMonitorStore } from '@/stores/monitor-store';
import { SessionLink } from './SessionLink';
import { SessionPinButton } from './SessionPinButton';

async function archiveSession(session: ServerSession) {
  await post(`/servers/${encodeURIComponent(session.connectionId)}/sessions/${encodeURIComponent(session.id)}/archive`, { name: session.name, cwd: session.cwd });
  await useMonitorStore.getState().refresh();
}

// `source` names the server where the row stands outside its server. `onLeave` runs before the row removes itself.
export const SessionRow = memo(function SessionRow({ rowKey, session, source, selected, stale, onOpen, onLeave }: {
  rowKey: string; session: ServerSession; source?: string; selected: boolean; stale: boolean;
  onOpen: (session: ServerSession) => void; onLeave?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const touch = useTouch();
  async function archive() {
    setBusy(true); setError('');
    try { await archiveSession(session); onLeave?.(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const suffix = source ? ` · ${source}` : '';
  return <>
    <div className="session-row" data-selected={selected}>
      <SessionLink session={session} source={source} selected={selected} stale={stale} onOpen={onOpen} />
      <span className="row-actions">{touch
        ? <TouchActions rowKey={rowKey} label={session.name + suffix} busy={busy} onArchive={archive} onLeave={onLeave} />
        : <>
          <SessionPinButton sessionKey={rowKey} label={`${session.name} · ${session.toolName}${suffix}`} className="session-action" onToggle={onLeave} />
          <Button variant="ghost" size="icon-sm" className="session-action text-muted-foreground" disabled={busy}
            aria-label={`Archive ${session.name}${suffix}`} title="Archive in Gate" onClick={() => void archive()}><Archive /></Button>
        </>}</span>
    </div>
    {error && <p role="alert" className="sidebar-note text-destructive">{error}</p>}
  </>;
}, (prev, next) =>
  prev.rowKey === next.rowKey && prev.source === next.source && prev.selected === next.selected && prev.stale === next.stale &&
  prev.onOpen === next.onOpen && prev.onLeave === next.onLeave && sameSession(prev.session, next.session));

// Radix builds a menu for each trigger, which slows down a long list. Build it at the first tap.
function TouchActions({ rowKey, label, busy, onArchive, onLeave }: { rowKey: string; label: string; busy: boolean; onArchive: () => Promise<void>; onLeave?: () => void }) {
  const [used, setUsed] = useState(false);
  const button = <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label={`Actions for ${label}`} aria-haspopup="menu"
    onClick={used ? undefined : () => setUsed(true)}><Ellipsis /></Button>;
  if (!used) return button;
  return <Menu defaultOpen>
    <MenuTrigger asChild>{button}</MenuTrigger>
    <MenuContent align="end" className="w-44">
      <PinItem rowKey={rowKey} onLeave={onLeave} />
      <MenuItem disabled={busy} onSelect={() => void onArchive()}><Archive aria-hidden="true" />Archive</MenuItem>
    </MenuContent>
  </Menu>;
}

// An open menu keeps its rows, even if the session is pinned elsewhere meanwhile. The tap does what the label says.
// It follows the store only to be usable again once an earlier pin is saved.
function PinItem({ rowKey, onLeave }: { rowKey: string; onLeave?: () => void }) {
  const [pinned] = useState(() => useMonitorStore.getState().pinnedSessions.includes(rowKey));
  const saving = useMonitorStore((state) => state.savingPins || !state.servers);
  return <MenuItem disabled={saving} onSelect={() => { void useMonitorStore.getState().toggleSessionPin(rowKey, !pinned); onLeave?.(); }}>
    {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}{pinned ? 'Unpin' : 'Pin'}</MenuItem>;
}
