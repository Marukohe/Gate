import { Fragment, memo } from 'react';
import { SessionFileContext } from '@/lib/message-url';
import type { ShellRun } from '@/stores/session-view-store';
import type { Item } from '../../../../server/src/types';
import { MessageBubble } from './MessageBubble';
import { ShellOutput } from './ShellOutput';

export const ConversationItems = memo(function ConversationItems({ items, shellRuns, fileEndpoint, simpleMode }: {
  items?: Item[]; shellRuns: ShellRun[]; fileEndpoint: string; simpleMode: boolean;
}) {
  const visibleRuns = simpleMode ? [] : shellRuns;
  const byItem = new Map<string, ShellRun[]>();
  for (const run of visibleRuns) {
    if (run.afterItemId === undefined) continue;
    const runs = byItem.get(run.afterItemId);
    if (runs) runs.push(run); else byItem.set(run.afterItemId, [run]);
  }
  return <>
    <SessionFileContext value={fileEndpoint}>
      {items?.map(item => {
        if (simpleMode && item.kind === 'tool') return null;
        const runs = byItem.get(item.id);
        byItem.delete(item.id);
        return <Fragment key={item.id}>
          <MessageBubble item={item} />
          {runs?.map(run => <ShellOutput key={run.id} run={run} />)}
        </Fragment>;
      })}
    </SessionFileContext>
    {visibleRuns.filter(run => run.afterItemId === undefined || byItem.has(run.afterItemId)).map(run => <ShellOutput key={run.id} run={run} />)}
  </>;
});
