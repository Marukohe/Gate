import { useRef, type ComponentProps, type KeyboardEvent } from 'react';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { useSessionViewStore } from '@/stores/session-view-store';

export function SessionMessageInput({ viewKey, ...props }: Pick<ComponentProps<typeof Textarea>, 'ref' | 'disabled' | 'className'> & { viewKey: string }) {
  const text = useSessionViewStore(state => state.views[viewKey]?.text ?? '');
  return <MessageInput {...props} value={text}
    onChange={event => useSessionViewStore.getState().update(viewKey, { text: event.target.value })} />;
}

// onKey sees keys outside an IME composition first and returns true for those it used.
export function MessageInput({ onKey, className, ...props }: Omit<ComponentProps<typeof Textarea>, 'onKeyDown' | 'onBlur' | 'onCompositionStart' | 'onCompositionEnd'> & {
  onKey?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}) {
  const composing = useRef(false);
  return <Textarea aria-label="Message" placeholder="Message" rows={1} className={cn('max-h-32 min-h-10 min-w-0 flex-1 resize-none py-[9px] max-[359px]:px-2 leading-5', className)} {...props}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; }}
    onBlur={() => { composing.current = false; }}
    onKeyDown={(event) => {
      // IME confirmation can arrive after compositionend with isComposing already false.
      if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (onKey?.(event)) { event.preventDefault(); return; }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }
    }} />;
}
