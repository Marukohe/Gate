import { memo } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { GateMark } from '@/components/GateMark';
import { MemberAvatar } from './MemberAvatar';
import { TeamMessageRow, type RowContext } from './TeamMessageRow';
import { describe, isOpened, lineFaces, plainText, senderName, verdict, type Line, type Phrase } from './simple';


function Faces({ line, context }: { line: Line; context: RowContext }) {
  if (line.type === 'more') return <span className="team-line-faces" />;
  if (line.type === 'notes') return <span className="team-line-faces [&>.gate-mark]:size-5!"><GateMark variant="avatar" /></span>;
  const { ids, extra } = lineFaces(line);
  const people = ids.filter(id => context.members.has(id));
  return <span className="team-line-faces">{people.map((id) => <MemberAvatar key={id} member={context.members.get(id)} index={context.order.get(id)} size="size-5" />)}
    {extra > 0 && <span aria-hidden="true" className="ml-0.5 text-xs">+{extra}</span>}</span>;
}
function Sentence({ phrase: [before, title, after], result }: { phrase: Phrase; result: string }) {
  return <span className="min-w-0 flex-1 break-words">{before}{title && <strong className="font-medium text-foreground">{title}</strong>}{after}
    {result && <> · <span className="font-medium whitespace-nowrap monitor-passed"><Check aria-hidden="true" className="mr-0.5 inline size-3.5 align-[-2px]" />{result}</span></>}</span>;
}

interface LineProps {
  line: Line; context: RowContext; opened: ReadonlySet<number>; onToggle: (line: Line, open: boolean, nested: boolean) => void;
  // Far from the view: closed, and as high as the complete row.
  height?: number; nested?: boolean;
}

const phrase = (line: Line, context: RowContext) => describe(line, senderName(context.members), context.items, context.active);
function facts({ line, context, height, nested, opened }: LineProps) {
  const { ids, extra } = lineFaces(line);
  return JSON.stringify([line.type, phrase(line, context), verdict(line), extra, ids.map((id) => id && [context.members.get(id)?.handle, context.members.get(id)?.role, context.members.get(id)?.title, context.order.get(id)]),
    line.messages.map(({ id }) => id), height, nested, isOpened(line, opened)]);
}
// The closed line keeps its messages as plain text: find in page reaches and opens them.
export const TeamLineRow = memo(function TeamLineRow({ line, context, opened, onToggle, height, nested }: LineProps) {
  const open = height === undefined && isOpened(line, opened), light = height !== undefined;
  const Tag = nested ? 'div' : 'article';
  return <Tag className={light ? 'team-row-light team-line-light' : 'pt-0.5'} style={light ? { height } : undefined} data-line={line.type} data-light={light ? '' : undefined}
    {...nested ? {} : { 'data-message-id': line.messages[0].id }}>
    <details className="team-details" open={open} onToggle={(event) => { if (event.target === event.currentTarget) onToggle(line, event.currentTarget.open, !!nested); }}>
      <summary className="team-line">
        {!light && <Faces line={line} context={context} />}
        <Sentence phrase={phrase(line, context)} result={verdict(line)} />
        {!light && <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />}
      </summary>
      {!open ? <div>{plainText(line.messages, context.members)}</div>
        : line.lines ? line.lines.map((entry) => <TeamLineRow key={entry.messages[0].id} line={entry} context={context} opened={opened} onToggle={onToggle} nested />)
          : <div className="team-line-messages">{line.messages.map((message, index) => <TeamMessageRow key={message.id} message={message} previous={line.messages[index - 1]} context={context} showTask={false} highlighted={false} />)}</div>}
    </details>
  </Tag>;
}, (before, after) => before.onToggle === after.onToggle
  && ((before.line === after.line && before.context === after.context && before.opened === after.opened && before.height === after.height)
    // An open line shows whole messages, which compare themselves.
    || (!isOpened(after.line, after.opened) && facts(before) === facts(after) && before.line.messages.every((message, index) => message.text === after.line.messages[index].text))));
