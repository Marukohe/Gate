import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, AtSign, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import type { TeamActivity, TeamMember, TeamMessage } from '@shared/types';
import { doingText, roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { MemberSessionSummary, type MemberTurnState } from './MemberModel';
import { MemberProgress } from './MemberProgress';
import { SidePanel, type PanelPlace } from './SidePanel';
import type { RowContext } from './TeamMessageRow';
import type { OpenedMember } from './use-side-panel';

interface PanelProps {
  team: string; members: TeamMember[]; activity: TeamActivity[]; questions: TeamMessage[]; context: RowContext; turns: Map<string, MemberTurnState>;
  canMention: (member: TeamMember) => boolean; onMention: (handle: string) => void; onPause: (member: TeamMember, paused: boolean) => void; onRenew: (member: TeamMember) => void;
}
const waitingFor = ({ itemId = '', taskId = '' }: TeamActivity, { items, tasks }: RowContext) => {
  const title = (items.get(itemId) ?? tasks.get(taskId))?.title;
  return title ? ` · ${title}` : '';
};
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

function MemberEntry({ team, member, open, queued, onOpen, activity, questions, context, turns, canMention, onMention, onPause, onRenew }: Omit<PanelProps, 'members'> & { member: TeamMember; open: boolean; queued?: TeamActivity; onOpen: () => void }) {
  const server = useMonitorStore((state) => state.servers?.find(({ id }) => id === member.serverId));
  const session = server?.sessions.find(({ id }) => id === member.sessionId);
  const running = activity.find(({ state }) => state === 'running'), offline = !!server && server.state !== 'connected';
  // Opening the panel should not replay the pulse for work already underway.
  const [initialStart] = useState(running?.startedAt);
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
  return <li data-member={member.id}>
    <button type="button" className="panel-row team-member" data-new-turn={running && running.startedAt !== initialStart ? '' : undefined} aria-expanded={open} aria-label={`${member.handle}, ${roleLabel(member)}, ${state}`} onClick={onOpen}>
      <MemberAvatar member={member} index={context.order.get(member.id)} active={!!running && !offline} size="size-8" />
      <span className="min-w-0 flex-1"><span className="block truncate"><strong className="text-sm font-semibold">{member.handle}</strong> <span className="text-xs text-muted-foreground">{roleLabel(member)}</span></span>
        <span className={`block truncate text-xs ${offline ? 'monitor-error' : doing ? 'monitor-running' : 'text-muted-foreground'}`}>{line}</span></span>
      <ChevronDown aria-hidden="true" className={`size-4 shrink-0 text-muted-foreground ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <div role="group" aria-label={member.handle} className="team-member-details">
      {turn && <MemberProgress key={`${turn.entry.taskId}:${turn.entry.itemId}:${turn.entry.startedAt}`} team={team} turn={turn.entry} ended={!!turn.ended} endedAt={turn.endedAt} offline={offline} context={context} questions={questions} />}
      {activity.map((entry, index) => entry.state === 'queued' && <div key={index} className="rounded-lg bg-muted px-3 py-2 text-xs">
        <p className="font-medium break-words">Up next{waitingFor(entry, context)}</p>
        {entry.note && <p className="mt-0.5 break-words text-muted-foreground">{entry.note}</p>}
      </div>)}
      <div className="team-member-actions">
        {member.sessionId && <Button type="button" variant="outline" size="sm" onClick={() => context.onOpenSession(member.serverId, member.sessionId!)}>Open session<ArrowUpRight /></Button>}
        {canMention(member) && <Button type="button" variant="outline" size="sm" onClick={() => onMention(member.handle)}><AtSign />Mention</Button>}
      </div>
      <div className="space-y-1.5 text-xs text-muted-foreground">
        <p className="break-words">{member.duty}{member.taskId ? ' For one task.' : ''}</p>
        <p className="break-all">{server ? `${server.toolName ?? server.tool} on ${server.name}` : 'Tool not connected'}<br />{member.cwd}</p>
        <MemberSessionSummary key={sessionKey(member.serverId, member.sessionId ?? '')} serverId={member.serverId} sessionId={member.sessionId} snapshot={session}
          lastMessageId={turns.get(member.id)?.lastMessageId} running={!!running} savedModel={member.model} savedEffort={member.effort} />
      </div>
      <div className="team-member-actions -ml-2.5 text-muted-foreground">
        <Button type="button" variant="ghost" size="sm" onClick={() => onPause(member, !member.paused)}>{member.paused ? 'Resume member' : 'Pause member'}</Button>
        {member.sessionId && !running && <Button type="button" variant="ghost" size="sm" onClick={() => {
          if (window.confirm(`Start a new session for ${member.handle}? It no longer remembers earlier conversations. The old session stays in its tool.`)) onRenew(member);
        }}>New session</Button>}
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
  const mention = useRef<string | null>(null);
  // In the sheet the message takes the focus, not the button that opened this.
  return <SidePanel title="Members" count={String(props.members.length)} docked={docked} takeFocus={takeFocus} returnTo={returnTo} onClose={onClose} onClosed={() => { if (mention.current) props.onMention(mention.current); return !!mention.current; }}>
    <List {...props} onMention={docked ? props.onMention : (handle) => { mention.current = handle; onClose(); }} />
  </SidePanel>;
}
