import { useRef, type ComponentProps } from 'react';
import { Textarea } from '@/components/ui/textarea';

export function MessageInput(props: Omit<ComponentProps<typeof Textarea>, 'onKeyDown' | 'onBlur' | 'onCompositionStart' | 'onCompositionEnd'>) {
  const composing = useRef(false);
  return <Textarea aria-label="Message" placeholder="Message" rows={1} className="max-h-32 min-h-10 min-w-0 flex-1 resize-none py-[9px] leading-5" {...props}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; }}
    onBlur={() => { composing.current = false; }}
    onKeyDown={(event) => {
      // IME confirmation can arrive after compositionend with isComposing already false.
      if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }
    }} />;
}
