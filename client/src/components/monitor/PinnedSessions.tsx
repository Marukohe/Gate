import { useCallback, useRef, useState } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Frame } from '@/components/ui/frame';
import type { SessionTarget } from '@/lib/attention';
import { serverLabel, type ServerGroup, type ServerSession } from '@/lib/server-groups';
import { sessionKey } from '@/stores/session-view-store';
import { useMonitorStore } from '@/stores/monitor-store';
import { useUIStore } from '@/stores/ui-store';
import { PinnedRowsHandle } from './PinnedRowsHandle';
import { SessionRow } from './SessionRow';
import { ToolTag } from './ToolTag';

function sessionChoices(groups: ServerGroup[]) {
  return groups.flatMap((group) => {
    const source = serverLabel(group);
    return group.sessions.map((session) => ({ key: sessionKey(session.connectionId, session.id), session, source }));
  });
}

export function PinnedSessions({ groups, visibleGroups, current, stale, choosing, onChoosing, onFocusFallback, onOpen }: {
  groups: ServerGroup[]; visibleGroups: ServerGroup[]; current: SessionTarget | null; stale: boolean; choosing: boolean; onChoosing: (open: boolean) => void;
  onFocusFallback: () => void;
  onOpen: (session: ServerSession) => void;
}) {
  const pinned = useMonitorStore((state) => state.pinnedSessions);
  const pinError = useMonitorStore((state) => state.pinError);
  const clearPinError = useMonitorStore((state) => state.clearPinError);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const rows = useUIStore((state) => state.pinnedRows);
  const setRows = useUIStore((state) => state.setPinnedRows);
  const saveRows = useUIStore((state) => state.savePinnedRows);
  const visible = pinned.length ? new Map(sessionChoices(visibleGroups).map((choice) => [choice.key, choice])) : null;
  const shortcuts = pinned.flatMap((key) => visible?.get(key) ?? []);

  // The row takes the focused button with it when it leaves the list.
  const several = shortcuts.length > 1;
  const leave = useCallback(() => { if (several) trigger.current?.focus(); else onFocusFallback(); }, [several, onFocusFallback]);

  return <section aria-label="Pinned sessions" className="sidebar-section" data-empty={!shortcuts.length || undefined}>
      {shortcuts.length > 0 && <div className="sidebar-section-header"><h2>Pinned</h2>
        <Button ref={trigger} onClick={() => onChoosing(true)} variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Choose pinned sessions" title="Choose pinned sessions"><Plus /></Button></div>}
    {choosing && <Frame title="Pin sessions" note={pinned.length ? `${pinned.length} pinned` : undefined} about="Choose which sessions appear at the top of the sidebar." error={pinError || undefined} onClose={() => onChoosing(false)}>
      <PinChoices groups={groups} pinned={pinned} />
    </Frame>}
    {pinError && <div role="alert" className="sidebar-note flex items-start justify-between gap-2 text-destructive">
      <span className="min-w-0 flex-1 break-words">{pinError}</span>
      <button type="button" aria-label="Dismiss pin error" className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" onClick={clearPinError}><X className="size-3.5" /></button>
    </div>}
    {shortcuts.length > 0 && <div className="sidebar-box">
      <ul ref={list} id="pinned-shortcuts" aria-label="Pinned shortcuts" style={{ '--pinned-rows': rows } as React.CSSProperties}
        className="pinned-shortcuts overflow-y-auto overscroll-contain">
        {shortcuts.map(({ key, session, source }) => {
          const selected = current?.serverId === session.connectionId && current.threadId === session.id;
          return <li key={key}><SessionRow rowKey={key} session={session} source={source} selected={selected} stale={stale} onOpen={onOpen} onLeave={leave} /></li>;
        })}
      </ul>
      <PinnedRowsHandle rows={rows} onChange={setRows} onCommit={saveRows}
        rowHeight={() => list.current?.querySelector('li')?.getBoundingClientRect().height ?? 0} />
    </div>}
  </section>;
}

function PinChoices({ groups, pinned }: { groups: ServerGroup[]; pinned: string[] }) {
  const saving = useMonitorStore((state) => state.savingPins);
  const togglePin = useMonitorStore((state) => state.toggleSessionPin);
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const choices = sessionChoices(groups).filter(({ session, source }) =>
    `${session.name} ${session.cwd} ${source} ${session.toolName}`.toLowerCase().includes(search));
  return <>
    <div className="gate-find"><Search aria-hidden="true" /><input aria-label="Search sessions to pin" placeholder="Find a session" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
    <ul className="gate-rows min-h-[min(40dvh,20rem)]">
      {choices.map(({ key, session, source }) => <li key={key}>
        <label className="gate-row">
          <Checkbox checked={pinned.includes(key)} disabled={saving} onChange={() => void togglePin(key)} />
          <span className="gate-row-main"><span className="gate-row-name">{session.name}</span>
            <span className="gate-row-note" title={session.cwd}>{source} · {session.cwd}</span></span>
          <ToolTag name={session.toolName} />
        </label>
      </li>)}
      {!choices.length && <li className="field-help py-8 text-center">No matching sessions.</li>}
    </ul>
  </>;
}
