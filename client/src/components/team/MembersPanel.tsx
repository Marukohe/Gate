import { useRef, useState } from 'react';
import { AtSign, ChevronRight, ExternalLink, Pause, Play, RotateCcw, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { focusMovedOn } from '@/lib/utils';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import type { TeamActivity, TeamMember } from '@shared/types';
import { doingText, roleNames } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { MemberSessionSummary, type MemberTurnState } from './TeamEditor';
import type { RowContext } from './TeamMessageRow';
import { Elapsed } from './WorkingNow';

interface PanelProps {
  members: TeamMember[]; activity: TeamActivity[]; context: RowContext; turns: Map<string, MemberTurnState>; simple: boolean;
  canMention: (member: TeamMember) => boolean; onMention: (handle: string) => void; onPause: (member: TeamMember, paused: boolean) => void; onRenew: (member: TeamMember) => void;
}
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function MemberEntry({ member, open, onOpen, activity, context, turns, simple, canMention, onMention, onPause, onRenew }: Omit<PanelProps, 'members'> & { member: TeamMember; open: boolean; onOpen: () => void }) {
  const server = useMonitorStore((state) => state.servers?.find(({ id }) => id === member.serverId));
  const session = server?.sessions.find(({ id }) => id === member.sessionId);
  const running = activity.find(({ state }) => state === 'running'), offline = !!server && server.state !== 'connected';
  // Opening the panel should not replay the pulse for work already underway.
  const [initialStart] = useState(running?.startedAt);
  const state = member.paused ? 'Paused' : running ? 'Working' : activity.length ? 'Up next' : offline ? 'Offline' : 'Idle';
  return <li>
    <button type="button" className="team-member" data-new-turn={running && running.startedAt !== initialStart ? '' : undefined} aria-expanded={open} aria-label={`${member.handle}, ${roleNames[member.role]}, ${state}`} onClick={onOpen}>
      <MemberAvatar member={member} index={context.order.get(member.id)} active={!!running} size="size-9" />
      <span className="min-w-0 flex-1"><span className="block truncate"><strong className="text-sm font-semibold">{member.handle}</strong> <span className="text-xs text-muted-foreground">{roleNames[member.role]}</span></span>
        <span className={`block truncate text-xs ${offline && !running ? 'monitor-error' : 'text-muted-foreground'}`}>{running ? capital(doingText(running, running.itemId ? context.items.get(running.itemId) : undefined)) : state}</span></span>
      <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 text-muted-foreground ${open ? 'rotate-90' : ''}`} />
    </button>
    {open && <div role="group" aria-label={member.handle} className="space-y-3 pb-4 pl-16 pr-4 text-sm">
      <p className="break-words text-muted-foreground">{member.duty}{member.taskId ? ' For one task.' : ''}</p>
      <p className="text-xs break-all text-muted-foreground">{server ? `${server.toolName ?? server.tool} on ${server.name}` : 'Tool not connected'}<br />{member.cwd}</p>
      <MemberSessionSummary key={sessionKey(member.serverId, member.sessionId ?? '')} serverId={member.serverId} sessionId={member.sessionId} snapshot={session}
        lastMessageId={turns.get(member.id)?.lastMessageId} running={!!running} savedModel={member.model} savedEffort={member.effort} />
      {activity.map((entry, index) => <div key={index} className="rounded-lg bg-muted px-3 py-2 text-xs">
        <p className="font-medium">{entry.state === 'running' ? <>Working, <Elapsed from={entry.startedAt} /></> : 'Up next'}</p>
        {entry.note && (!simple || entry.state === 'queued') && <p className="mt-0.5 break-words text-muted-foreground">{entry.note}</p>}
      </div>)}
      <div className="flex flex-wrap gap-2">
        {canMention(member) && <Button type="button" variant="outline" size="sm" onClick={() => onMention(member.handle)}><AtSign />Mention</Button>}
        {member.sessionId && <Button type="button" variant="outline" size="sm" onClick={() => context.onOpenSession(member.serverId, member.sessionId!)}><ExternalLink />Open session</Button>}
        <Button type="button" variant="outline" size="sm" onClick={() => onPause(member, !member.paused)}>{member.paused ? <><Play />Resume member</> : <><Pause />Pause member</>}</Button>
        {member.sessionId && !running && <Button type="button" variant="ghost" size="sm" onClick={() => {
          if (window.confirm(`Start a new session for ${member.handle}? It no longer remembers earlier conversations. The old session stays in its tool.`)) onRenew(member);
        }}><RotateCcw />New session</Button>}
      </div>
    </div>}
  </li>;
}
function List({ members, activity, ...props }: PanelProps) {
  const [opened, setOpened] = useState<string | null>(null);
  return <ul className="min-h-0 flex-1 overflow-y-auto py-1.5">{members.map((member) => <MemberEntry key={member.id} {...props} member={member}
    activity={activity.filter(({ memberId }) => memberId === member.id)} open={opened === member.id} onOpen={() => setOpened(opened === member.id ? null : member.id)} />)}</ul>;
}

/** Beside the chat when there is room, otherwise a sheet above it that keeps the focus inside. */
export function MembersPanel({ docked, onClose, ...props }: PanelProps & { docked: boolean; onClose: () => void }) {
  const mention = useRef<string | null>(null), opener = useRef<Element | null>(null);
  const close = <Button type="button" variant="ghost" size="icon-sm" aria-label="Close members" className="text-muted-foreground"><X /></Button>;
  if (docked) return <aside aria-label="Members" className="team-members border-l">
    <div className="team-members-header"><h2>Members</h2><span onClick={onClose}>{close}</span></div><List {...props} /></aside>;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35" />
    <Dialog.Content aria-label="Members" aria-describedby={undefined} className="team-members fixed inset-y-0 right-0 z-50 max-w-[88vw] border-l outline-none"
      onOpenAutoFocus={() => { opener.current = document.activeElement; }}
      // The message takes the focus, not the button that opened this.
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (mention.current) props.onMention(mention.current);
        else if (!focusMovedOn(event) && opener.current instanceof HTMLElement) opener.current.focus();
      }}>
      <div className="team-members-header"><Dialog.Title>Members</Dialog.Title><Dialog.Close asChild>{close}</Dialog.Close></div>
      <List {...props} onMention={(handle) => { mention.current = handle; onClose(); }} />
    </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
