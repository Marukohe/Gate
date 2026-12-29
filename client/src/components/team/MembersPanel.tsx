import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, Pause, Play } from 'lucide-react';
import { useMonitorStore } from '@/stores/monitor-store';
import type { TeamActivity, TeamMember, TeamMessage } from '@shared/types';
import { doingText, roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import type { MemberTurnState } from './MemberModel';
import { MemberProgress } from './MemberProgress';
import { SidePanel, type PanelPlace } from './SidePanel';
import type { RowContext } from './TeamMessageRow';
import type { OpenedMember } from './use-side-panel';

interface PanelProps {
  team: string; members: TeamMember[]; activity: TeamActivity[]; questions: TeamMessage[]; context: RowContext; turns: Map<string, MemberTurnState>;
  onPause: (member: TeamMember, paused: boolean) => Promise<void>;
}
const queuedTitle = ({ itemId = '', taskId = '' }: TeamActivity, { items, tasks }: RowContext) =>
  (items.get(itemId) ?? tasks.get(taskId))?.title;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The turn that the open details are about. It stays there after its end, until they are closed. */
function useTurn(running: TeamActivity | undefined, open: boolean, last = 0) {
  const [turn, setTurn] = useState<{ entry: TeamActivity; ended?: boolean; endedAt?: number } | null>(null);
  if (!open) { if (turn) setTurn(null); }
  else if (running) { if (turn?.entry !== running || turn.ended) setTurn({ entry: running }); }
  else if (turn && !turn.endedAt) {
    // The message that ends a turn says when. A stopped turn has none.
    const endedAt = last > (turn.entry.startedAt ?? 0) ? last : undefined;
    if (!turn.ended || endedAt) setTurn({ ...turn, ended: true, endedAt });
  }
  return open ? turn : null;
}

function MemberEntry({ team, member, open, queued, onOpen, activity, questions, context, turns, onPause }: Omit<PanelProps, 'members'> & { member: TeamMember; open: boolean; queued?: TeamActivity; onOpen: () => void }) {
  const server = useMonitorStore((state) => state.servers?.find(({ id }) => id === member.serverId));
  const running = activity.find(({ state }) => state === 'running'), offline = !!server && server.state !== 'connected';
  // Opening the panel should not replay the pulse for work already underway.
  const [initialStart] = useState(running?.startedAt);
  const [pausing, setPausing] = useState(false);
  const [pauseError, setPauseError] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  if (!open && pauseError) setPauseError('');
  // Opened from work that waits, the details are not about what runs meanwhile. That may be an earlier turn of the same task,
  // so the work has only started once nothing like it waits any more.
  const same = (entry: TeamActivity) => entry.taskId === queued?.taskId && entry.itemId === queued?.itemId;
  const elsewhere = !!queued && !!running && (!same(running) || activity.some((entry) => entry.state === 'queued' && same(entry)));
  const turn = useTurn(running, open && !elsewhere, turns.get(member.id)?.lastMessageAt);
  // Nothing is known about the work on a machine that is not connected.
  const state = member.paused ? 'Paused' : offline ? 'Offline' : running ? 'Working' : activity.length ? 'Up next' : turn ? 'Just finished' : 'Idle';
  // The details name the work, so the line above them does not repeat it.
  const doing = running && !offline;
  const line = running && !offline ? capital(doingText(running, running.itemId ? context.items.get(running.itemId) : undefined, !!turn)) : state;
  const togglePause = async () => {
    if (pausing) return;
    setPausing(true);
    setPauseError('');
    try {
      await onPause(member, !member.paused);
    } catch (error) {
      if (alive.current) setPauseError((error as Error).message || 'Request failed.');
    } finally {
      if (alive.current) setPausing(false);
    }
  };
  return <li data-member={member.id}>
    <button type="button" className="panel-row team-member" data-new-turn={running && running.startedAt !== initialStart ? '' : undefined} aria-expanded={open} aria-label={`${member.handle}, ${roleLabel(member)}, ${state}`} onClick={onOpen}>
      <MemberAvatar member={member} index={context.order.get(member.id)} active={!!running && !offline} size="size-8" />
      <span className="min-w-0 flex-1"><span className="block truncate"><strong className="text-sm font-semibold">{member.handle}</strong> <span className="text-xs text-muted-foreground">{roleLabel(member)}</span></span>
        <span className={`block truncate text-xs ${offline ? 'monitor-error' : doing ? 'monitor-running' : 'text-muted-foreground'}`}>{line}</span></span>
      <ChevronDown aria-hidden="true" className={`size-4 shrink-0 text-muted-foreground ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <div role="group" aria-label={member.handle} className="team-member-details">
      {turn && <MemberProgress key={`${turn.entry.taskId}:${turn.entry.itemId}:${turn.entry.startedAt}`} team={team} turn={turn.entry} ended={!!turn.ended} endedAt={turn.endedAt} offline={offline} context={context} questions={questions} />}
      {activity.map((entry, index) => {
        if (entry.state !== 'queued') return null;
        const title = queuedTitle(entry, context);
        const heading = line === 'Up next' ? title : title ? `Up next · ${title}` : 'Up next';
        return <div key={index} className="min-w-0">
          {heading && <p className="text-sm break-words text-foreground">{heading}</p>}
          {entry.note && <p className={`${heading ? 'mt-0.5 ' : ''}text-xs break-words text-muted-foreground`}>{entry.note}</p>}
        </div>;
      })}
      <div className="team-member-pause-area">
        {pauseError && <p role="alert" className="mb-1.5 text-xs break-words text-destructive">{pauseError}</p>}
        <button type="button" className="team-member-pause" aria-disabled={pausing || undefined} onClick={() => void togglePause()}>
          {member.paused ? <Play aria-hidden="true" className="size-3.5" /> : <Pause aria-hidden="true" className="size-3.5" />}
          {member.paused ? 'Resume member' : 'Pause member'}
        </button>
      </div>
    </div>}
  </li>;
}
interface Choice { opened: OpenedMember | null; onOpened: (member: OpenedMember | null) => void; target: { id: string } | null; onReached: () => void }
function List({ members, activity, opened, onOpened, target, onReached, ...props }: PanelProps & Choice) {
  const list = useRef<HTMLUListElement>(null);
  // Before the sheet looks for something to focus.
  useLayoutEffect(() => {
    const entry = target && list.current?.querySelector<HTMLElement>(`[data-member="${CSS.escape(target.id)}"]`);
    if (!entry) return;
    list.current!.scrollTop += entry.getBoundingClientRect().top - list.current!.getBoundingClientRect().top;
    entry.querySelector('button')!.focus({ preventScroll: true });
    onReached();
  }, [target, onReached]);
  return <ul ref={list} className="panel-list">{members.map((member) => <MemberEntry key={member.id} {...props} member={member}
    activity={activity.filter(({ memberId }) => memberId === member.id)} open={opened?.id === member.id} queued={opened?.id === member.id ? opened.queued : undefined}
    onOpen={() => onOpened(opened?.id === member.id ? null : { id: member.id })} />)}</ul>;
}

export function MembersPanel({ docked, takeFocus, returnTo, onClose, ...props }: PanelProps & Choice & PanelPlace) {
  return <SidePanel title="Members" count={String(props.members.length)} docked={docked} takeFocus={takeFocus} returnTo={returnTo} onClose={onClose}>
    <List {...props} />
  </SidePanel>;
}
