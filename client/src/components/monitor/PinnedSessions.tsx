import { useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { SessionTarget } from '@/lib/attention';
import { serverLabel, type ServerGroup, type ServerSession } from '@/lib/server-groups';
import { sessionKey } from '@/stores/session-view-store';
import { useMonitorStore } from '@/stores/monitor-store';
import { useUIStore } from '@/stores/ui-store';
import { PinnedRowsHandle } from './PinnedRowsHandle';
import { SessionLink } from './SessionLink';
import { SessionPinButton } from './SessionPinButton';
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
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const rows = useUIStore((state) => state.pinnedRows);
  const setRows = useUIStore((state) => state.setPinnedRows);
  const saveRows = useUIStore((state) => state.savePinnedRows);
  const visible = pinned.length ? new Map(sessionChoices(visibleGroups).map((choice) => [choice.key, choice])) : null;
  const shortcuts = pinned.flatMap((key) => visible?.get(key) ?? []);

  return <section aria-label="Pinned sessions" className="pinned-section" data-empty={!shortcuts.length || undefined}>
    <Dialog open={choosing} onOpenChange={onChoosing}>
      {shortcuts.length > 0 && <div className="sidebar-section-header"><h2>Pinned</h2>
        <DialogTrigger asChild><Button ref={trigger} variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Choose pinned sessions" title="Choose pinned sessions"><Plus /></Button></DialogTrigger></div>}
      <DialogContent className="grid-cols-1 overflow-hidden p-4 sm:p-6">
        <DialogHeader className="pr-5">
          <DialogTitle>Pin sessions</DialogTitle>
          <DialogDescription className="sr-only">Choose which sessions appear at the top of the sidebar.</DialogDescription>
        </DialogHeader>
        <PinChoices groups={groups} pinned={pinned} />
      </DialogContent>
    </Dialog>
    {pinError && <p role="alert" className="px-2 text-xs text-destructive">{pinError}</p>}
    {shortcuts.length > 0 && <div>
      <ul ref={list} id="pinned-shortcuts" aria-label="Pinned shortcuts" style={{ '--pinned-rows': rows } as React.CSSProperties}
        className="pinned-shortcuts overflow-y-auto overscroll-contain">
        {shortcuts.map(({ key, session, source }) => {
          const selected = current?.serverId === session.connectionId && current.threadId === session.id;
          return <li key={key} className="session-row" data-selected={selected}>
            <SessionLink session={session} source={source} selected={selected} stale={stale} onOpen={onOpen} />
            <SessionPinButton className="session-action" sessionKey={key} label={`${session.name} · ${session.toolName} · ${source}`}
              onToggle={() => { if (shortcuts.length > 1) trigger.current?.focus(); else onFocusFallback(); }} />
          </li>;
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
    <Input aria-label="Search sessions to pin" placeholder="Find a session…" value={query} onChange={(event) => setQuery(event.target.value)} />
    <ul className="max-h-[min(50dvh,24rem)] divide-y overflow-y-auto rounded-lg border">
      {choices.map(({ key, session, source }) => <li key={key}>
        <label className="flex min-h-11 cursor-pointer items-center gap-2.5 px-2.5 py-1.5 hover:bg-accent">
          <Checkbox className="mt-0.5 self-start" checked={pinned.includes(key)} disabled={saving} onChange={() => void togglePin(key)} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm">{session.name}</span>
            <span className="block truncate text-xs text-muted-foreground" title={session.cwd}>{source} · {session.cwd}</span>
          </span>
          <ToolTag name={session.toolName} />
        </label>
      </li>)}
      {!choices.length && <li className="p-3 text-sm text-muted-foreground">No matching sessions.</li>}
    </ul>
  </>;
}
