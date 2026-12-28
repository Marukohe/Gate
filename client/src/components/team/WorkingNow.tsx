import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { TeamActivity } from '@shared/types';
import { doingText } from './labels';
import { MemberAvatar } from './MemberAvatar';
import type { RowContext } from './TeamMessageRow';

const elapsed = (from: number | undefined, now: number) => {
  if (!from) return '';
  const minutes = Math.floor(Math.max(0, now - from) / 60_000);
  return minutes < 1 ? 'just started' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
/** How long somebody has been at it, kept up to date while it is on screen. */
export function Elapsed({ from }: { from?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return <>{elapsed(from, now)}</>;
}

function Entry({ entry, context, simple }: { entry: TeamActivity; context: RowContext; simple: boolean }) {
  const member = context.members.get(entry.memberId), item = entry.itemId ? context.items.get(entry.itemId) : undefined;
  const running = entry.state === 'running';
  const face = <span className="flex w-7 shrink-0 justify-center"><MemberAvatar member={member} index={context.order.get(entry.memberId)} active={running} size="size-6" /></span>;
  const open = () => context.onOpenSession(entry.serverId, entry.sessionId!);
  if (simple && running) {
    const content = <>{face}<span className="min-w-0 flex-1 break-words"><strong className="font-medium text-foreground">{member?.handle}</strong> is {doingText(entry, item)}</span>
      <span className="shrink-0 text-xs whitespace-nowrap"><Elapsed from={entry.startedAt} /></span></>;
    return <li>{entry.sessionId ? <button type="button" className="team-working" title={`Open ${member?.handle}'s session`} onClick={open}>{content}<ChevronRight aria-hidden="true" className="size-3.5 shrink-0" /></button>
      : <div className="team-working">{content}</div>}</li>;
  }
  return <li className="team-working">{face}
    <span className="min-w-0 truncate"><strong className="font-medium text-foreground">{member?.handle}</strong>{' '}
      {!running ? entry.note : <>is {item?.status === 'review' ? 'reviewing' : 'working'}{item ? `${item.status === 'review' ? ' ' : ' on '}${item.title}` : ''}{entry.note ? <span className="text-muted-foreground/80">: {entry.note}</span> : '…'}</>}</span>
    {entry.sessionId && <button type="button" className="shrink-0 text-xs underline underline-offset-2 hover:text-foreground" onClick={open}>Open</button>}
  </li>;
}

export function WorkingNow({ live, waiting, context, simple }: { live: TeamActivity[]; waiting: TeamActivity[]; context: RowContext; simple: boolean }) {
  const [open, setOpen] = useState(false);
  if (!live.length && !waiting.length) return null;
  const many = simple && live.length > 3;
  return <div className={simple ? 'mt-[1.375rem] border-t pt-2' : 'mt-[1.375rem]'}>
    {many && <button type="button" aria-expanded={open} className="team-working" onClick={() => setOpen(!open)}>
      <span className="team-working-faces">{live.slice(0, 6).map((entry, index) => <MemberAvatar key={index} member={context.members.get(entry.memberId)} index={context.order.get(entry.memberId)} size="size-5" />)}</span>
      <span className="min-w-0 flex-1 font-medium text-foreground">{live.length} working</span>{open ? <ChevronDown aria-hidden="true" className="size-3.5" /> : <ChevronRight aria-hidden="true" className="size-3.5" />}</button>}
    {(!many || open || waiting.length > 0) && <ul aria-label="Working now" className="space-y-1">
      {[...many && !open ? [] : live, ...waiting].map((entry, index) => <Entry key={`${entry.state}:${entry.memberId}:${entry.taskId}:${entry.itemId}:${index}`} entry={entry} context={context} simple={simple} />)}
    </ul>}
  </div>;
}
