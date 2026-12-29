import { memo } from 'react';
import { SessionFileContext } from '@/lib/message-url';
import { isContextSummary } from '@/lib/session';
import type { ShellRun } from '@/stores/session-view-store';
import type { Item } from '@shared/types';
import { MessageBubble } from './MessageBubble';
import { ShellOutput } from './ShellOutput';
import { SimpleTurnRows, type UpdateControls } from './SimpleTurnRows';
import type { SimpleTurn } from './simple-turns';
import { withShellRuns } from './session-items';

export const ConversationItems = memo(function ConversationItems({ items, toolName, shellRuns, fileEndpoint, turns, opened, controls, streaming }: {
  items?: Item[]; toolName?: string; shellRuns: ShellRun[]; fileEndpoint: string; streaming?: boolean;
  turns?: SimpleTurn[]; opened: ReadonlySet<string>; controls: UpdateControls;
}) {
  if (turns) return <SessionFileContext value={fileEndpoint}>
    {turns.map((turn, i) => <SimpleTurnRows key={turn.key} turn={turn} tail={i === turns.length - 1}
      open={!!turn.foldId && opened.has(turn.foldId)} controls={controls}
      streaming={!!streaming && i === turns.length - 1} />)}
  </SessionFileContext>;
  const rows = withShellRuns(items ?? [], shellRuns);
  return <SessionFileContext value={fileEndpoint}>
    {rows.map(item => {
      if (!('kind' in item)) return <ShellOutput key={item.id} run={item} />;
      if (isContextSummary(item, toolName)) return <details key={item.id} data-message-id={item.id} className="my-3 px-4">
        <summary className="cursor-pointer py-1 text-xs text-muted-foreground hover:text-foreground">Context compacted</summary>
        <div className="mt-1 max-h-[min(50dvh,24rem)] overflow-y-auto rounded-lg bg-muted/50 p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</div>
      </details>;
      const itemStreaming = Boolean(streaming && item === items?.at(-1) && item.kind === 'assistant');
      return <MessageBubble key={item.id} item={item} streaming={itemStreaming} />;
    })}
  </SessionFileContext>;
});
