import { Fragment, memo } from 'react';
import { SessionFileContext } from '@/lib/message-url';
import { isContextSummary } from '@/lib/session';
import type { ShellRun } from '@/stores/session-view-store';
import type { Item } from '@shared/types';
import { MessageBubble } from './MessageBubble';
import { ShellOutput } from './ShellOutput';

export const ConversationItems = memo(function ConversationItems({ items, toolName, shellRuns, fileEndpoint, simpleMode, streaming }: {
  items?: Item[]; toolName?: string; shellRuns: ShellRun[]; fileEndpoint: string; simpleMode: boolean; streaming?: boolean;
}) {
  const visibleRuns = simpleMode || !shellRuns.length ? null : shellRuns;
  let byItem: Map<string, ShellRun[]> | null = null;
  if (visibleRuns) {
    byItem = new Map<string, ShellRun[]>();
    for (const run of visibleRuns) {
      if (run.afterItemId === undefined) continue;
      const runs = byItem.get(run.afterItemId);
      if (runs) runs.push(run); else byItem.set(run.afterItemId, [run]);
    }
  }
  const lastIndex = items ? items.length - 1 : -1;
  return <>
    <SessionFileContext value={fileEndpoint}>
      {items?.map((item, index) => {
        const runs = byItem?.get(item.id);
        if (runs) byItem!.delete(item.id);
        const itemStreaming = Boolean(streaming && index === lastIndex && item.kind === 'assistant');
        return <Fragment key={item.id}>
          {isContextSummary(item, toolName) ? <details data-message-id={item.id} className="my-3 px-4">
            <summary className="cursor-pointer py-1 text-xs text-muted-foreground hover:text-foreground">Context compacted</summary>
            <div className="mt-1 max-h-[min(50dvh,24rem)] overflow-y-auto rounded-lg bg-muted/50 p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</div>
          </details> : <MessageBubble item={item} streaming={itemStreaming} />}
          {runs?.map(run => <ShellOutput key={run.id} run={run} />)}
        </Fragment>;
      })}
    </SessionFileContext>
    {visibleRuns && visibleRuns.filter(run => run.afterItemId === undefined || byItem!.has(run.afterItemId)).map(run => <ShellOutput key={run.id} run={run} />)}
  </>;
});
