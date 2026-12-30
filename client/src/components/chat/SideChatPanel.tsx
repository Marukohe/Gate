import { useEffect, useRef, type FormEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowUp, LoaderCircle, Square, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { MessageInput } from './MessageInput';
import { askSideQuestion, cancelSideQuestion } from '@/lib/side-chat';
import { emptyView, sessionKey, useSessionViewStore } from '@/stores/session-view-store';

export function SideChatPanel({
  serverId,
  threadId,
  open,
  onClose,
}: {
  serverId: string;
  threadId: string;
  open: boolean;
  onClose: () => void;
}) {
  const key = sessionKey(serverId, threadId);
  const fileEndpoint = `/api/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}/file`;
  const { entries, draft, asking, disabled } = useSessionViewStore(useShallow((state) => {
    const view = state.views[key] ?? emptyView;
    return {
      entries: view.sideChat,
      draft: view.sideChatDraft,
      asking: view.sideChatAsking,
      disabled: view.sideChatDisabled,
    };
  }));
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastEntry = entries.at(-1);

  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }, [open, serverId, threadId]);

  useEffect(() => {
    const node = scrollRef.current;
    if (open && node) node.scrollTop = node.scrollHeight;
  }, [open, entries.length, lastEntry?.response, lastEntry?.error, lastEntry?.cancelled]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || asking || disabled) return;
    useSessionViewStore.getState().update(key, { sideChatDraft: '' });
    void askSideQuestion(serverId, threadId, question);
  }

  return (
    <aside
      id="session-sidechat"
      aria-label="Side chat"
      className="file-sidebar"
      hidden={!open}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="file-sidebar-header">
        <h2 className="min-w-0 flex-1 truncate font-semibold">
          Side chat <span className="ml-0.5 text-xs font-normal text-muted-foreground">/btw</span>
        </h2>
        {entries.length > 0 && !asking && (
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Clear side chat" title="Clear side chat"
            onClick={() => useSessionViewStore.getState().clearSideChat(key)}>
            <Trash2 className="size-3.5" />
          </Button>
        )}
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Close side chat" title="Close side chat" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3 text-sm">
        {entries.length === 0 ? (
          <div className="gate-none">
            <h3>Ask on the side</h3>
            <p>Answers use this conversation but never interrupt or change it.</p>
          </div>
        ) : (
          entries.map((entry) => {
            const pending = entry.response === undefined && !entry.error && !entry.cancelled;
            return (
              <div key={entry.id} className="space-y-2">
                <div className="flex justify-end">
                  <p className="max-w-[90%] whitespace-pre-wrap break-words rounded-md border bg-muted px-3 py-1.5 text-xs sm:text-sm">
                    {entry.question}
                  </p>
                </div>
                <div className="min-w-0 text-xs sm:text-sm">
                  {pending && (
                    <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                      <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                      <span>Thinking…</span>
                      <button type="button" className="underline hover:text-foreground"
                        onClick={() => cancelSideQuestion(serverId, threadId)}>Cancel</button>
                    </div>
                  )}
                  {entry.response !== undefined && (
                    <div className="space-y-1">
                      <Markdown text={entry.response} fileEndpoint={fileEndpoint} />
                      {entry.fallbackNotice && <p className="text-[11px] text-muted-foreground">{entry.fallbackNotice}</p>}
                    </div>
                  )}
                  {entry.cancelled && <p className="text-xs text-muted-foreground">Cancelled.</p>}
                  {entry.error && <p role="alert" className="break-words text-xs text-destructive">{entry.error}</p>}
                </div>
              </div>
            );
          })
        )}
      </div>

      <form onSubmit={submit} className="chat-compose compose-line m-3 mt-1">
        <MessageInput
          ref={inputRef}
          aria-label="Side question"
          placeholder="Ask a side question…"
          value={draft}
          disabled={disabled || asking}
          className="chat-text max-h-28"
          onChange={(event) => useSessionViewStore.getState().update(key, { sideChatDraft: event.target.value })}
        />
        {asking ? (
          <Button type="button" size="icon-sm" variant="outline" className="shadow-none" aria-label="Cancel side question" title="Cancel side question"
            onClick={() => cancelSideQuestion(serverId, threadId)}>
            <Square className="size-3.5" />
          </Button>
        ) : (
          <Button type="submit" size="icon-sm" aria-label="Send side question" title="Send side question"
            disabled={disabled || !draft.trim()}>
            <ArrowUp className="size-3.5" />
          </Button>
        )}
      </form>
    </aside>
  );
}
