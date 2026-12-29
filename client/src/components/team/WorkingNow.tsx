import { useEffect, useState } from 'react';
import type { TeamActivity } from '@shared/types';
import { doingText } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { duration, minutesSince } from './progress';
import type { RowContext } from './TeamMessageRow';

/** How long somebody has been at it, kept up to date while it is on screen. */
function Elapsed({ from }: { from?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!from) return null;
  const minutes = minutesSince(from, now);
  return <>{minutes < 1 ? 'just started' : duration(minutes)}</>;
}

/** Opens Members at the member of an entry with the details, or at the first of several without. */
type Show = (member: string, entry: TeamActivity | undefined, row: HTMLElement) => void;

function Entry({ entry, context, simple, onShow }: { entry: TeamActivity; context: RowContext; simple: boolean; onShow: Show }) {
  const member = context.members.get(entry.memberId), item = entry.itemId ? context.items.get(entry.itemId) : undefined;
  const running = entry.state === 'running';
  return <li><button type="button" className="team-working" data-working={entry.memberId} title={`Show ${member?.handle} in Members`} onClick={(event) => onShow(entry.memberId, entry, event.currentTarget)}>
    <span className="flex w-7 shrink-0 justify-center"><MemberAvatar member={member} index={context.order.get(entry.memberId)} active={running} size="size-6" /></span>
    <span className="min-w-0 flex-1 truncate"><strong className="font-medium text-foreground">{member?.handle}</strong>{' '}
      {!running ? entry.note : simple ? `is ${doingText(entry, item)}`
        : <>is {item?.status === 'review' ? 'reviewing' : 'working'}{item ? `${item.status === 'review' ? ' ' : ' on '}${item.title}` : ''}{entry.note ? <span className="text-muted-foreground/80">: {entry.note}</span> : '…'}</>}</span>
    {running && <span className="shrink-0 text-xs whitespace-nowrap tabular-nums"><Elapsed from={entry.startedAt} /></span>}
  </button></li>;
}

export function WorkingNow({ live, waiting, context, simple, onShow }: { live: TeamActivity[]; waiting: TeamActivity[]; context: RowContext; simple: boolean; onShow: Show }) {
  if (!live.length && !waiting.length) return null;
  const many = simple && live.length > 3, listed = many ? waiting : [...live, ...waiting];
  return <div className={simple ? 'mt-[1.375rem] border-t pt-2' : 'mt-[1.375rem]'}>
    {many && <button type="button" className="team-working" data-working="all" title="Show Members" onClick={(event) => {
      const first = context.active.find(({ id }) => live.some(({ memberId }) => memberId === id));
      onShow((first ?? context.members.get(live[0].memberId))?.id ?? '', undefined, event.currentTarget);
    }}>
      <span className="team-working-faces">{live.slice(0, 6).map((entry, index) => <MemberAvatar key={index} member={context.members.get(entry.memberId)} index={context.order.get(entry.memberId)} size="size-5" />)}</span>
      <span className="min-w-0 flex-1 font-medium text-foreground">{live.length} working</span></button>}
    {listed.length > 0 && <ul aria-label="Working now" className="space-y-1">
      {listed.map((entry, index) => <Entry key={`${entry.state}:${entry.memberId}:${entry.taskId}:${entry.itemId}:${index}`} entry={entry} context={context} simple={simple} onShow={onShow} />)}
    </ul>}
  </div>;
}
