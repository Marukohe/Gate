import { memo } from 'react';
import { SessionFileContext } from '@/lib/message-url';
import { isContextSummary } from '@/lib/session';
import type { ShellRun } from '@/stores/session-view-store';
import type { Item } from '@shared/types';
import { MessageBubble } from './MessageBubble';
import { ShellOutput } from './ShellOutput';
import { withShellRuns } from './session-items';

export const ConversationItems = memo(function ConversationItems({ items, toolName, shellRuns, fileEndpoint, simpleMode, streaming }: {
  items?: Item[]; toolName?: string; shellRuns: ShellRun[]; fileEndpoint: string; simpleMode: boolean; streaming?: boolean;
}) {
  const rows = simpleMode ? items : withShellRuns(items ?? [], shellRuns);
  return <SessionFileContext value={fileEndpoint}>
    {rows?.map(item => {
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
