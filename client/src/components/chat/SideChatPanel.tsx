import { useEffect, useRef, type FormEvent, type RefObject } from 'react';
import { ArrowUp, LoaderCircle, MessageCircleQuestion, Square, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { MessageInput } from './MessageInput';
import type { SideChatEntry } from '@/stores/session-view-store';

export function SideChatPanel({
  entries,
  draft,
  asking,
  disabled,
  fileEndpoint,
  inputRef,
  onDraftChange,
  onAsk,
  onCancel,
  onClear,
  onClose,
}: {
  entries: SideChatEntry[];
  draft: string;
  asking: boolean;
  disabled: boolean;
  fileEndpoint: string;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  onDraftChange: (value: string) => void;
  onAsk: (question: string) => void;
  onCancel: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastEntry = entries.at(-1);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [entries.length, lastEntry?.response, lastEntry?.error, lastEntry?.cancelled]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || asking || disabled) return;
    onDraftChange('');
    onAsk(question);
  }

  return (
    <section aria-label="Side chat" className="rounded-xl border bg-muted/20">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <MessageCircleQuestion aria-hidden="true" className="size-3.5 shrink-0 text-foreground/80" />
          <span className="font-medium text-foreground">Side chat</span>
          <span className="rounded border bg-background px-1 py-0.25 font-mono text-[10px]">/btw</span>
          <span className="hidden truncate sm:inline">· Ephemeral, won&apos;t interrupt or change history</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {entries.length > 0 && !asking && (
            <Button type="button" variant="ghost" size="xs" aria-label="Clear side chat" title="Clear side chat"
              className="h-6 px-1.5 text-muted-foreground" onClick={onClear}>
              <Trash2 className="size-3" />
            </Button>
          )}
          <Button type="button" variant="ghost" size="xs" aria-label="Close side chat" title="Close side chat"
            className="h-6 px-1.5 text-muted-foreground" onClick={onClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="max-h-[38dvh] space-y-3 overflow-y-auto px-3 py-2.5 text-sm">
        {entries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Ask a quick question using this conversation&apos;s context. Answers stay out of the main thread and won&apos;t interrupt a running turn.
          </p>
        ) : (
          entries.map((entry) => {
            const pending = entry.response === undefined && !entry.error && !entry.cancelled;
            return (
              <div key={entry.id} className="space-y-1.5">
                <div className="flex justify-end">
                  <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-1.5 text-xs sm:text-sm">
                    {entry.question}
                  </p>
                </div>
                <div className="min-w-0 px-1 text-xs sm:text-sm">
                  {pending && (
                    <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                      <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                      <span>Thinking…</span>
                      <button type="button" className="underline hover:text-foreground" onClick={onCancel}>Cancel</button>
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

      <form onSubmit={submit} className="flex items-end gap-2 border-t px-2.5 py-2">
        <MessageInput
          ref={inputRef}
          aria-label="Side question"
          placeholder="Ask a side question…"
          value={draft}
          disabled={disabled || asking}
          className="max-h-24 min-h-8 min-w-0 flex-1 resize-none py-1.5 text-xs sm:text-sm leading-5"
          onChange={(event) => onDraftChange(event.target.value)}
        />
        {asking ? (
          <Button type="button" size="icon-sm" variant="outline" aria-label="Cancel side question" onClick={onCancel}>
            <Square className="size-3.5" />
          </Button>
        ) : (
          <Button type="submit" size="icon-sm" aria-label="Send side question" disabled={disabled || !draft.trim()}>
            <ArrowUp className="size-3.5" />
          </Button>
        )}
      </form>
    </section>
  );
}
