import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, LoaderCircle, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, post } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { SessionTodo } from '../../../../server/src/types';
import { MessageInput } from './MessageInput';

type TodoList = { todos: SessionTodo[]; acceptsBatch?: boolean };

const labels: Record<SessionTodo['status'], string> = {
  queued: 'Queued', sending: 'Starting', running: 'Running', done: 'Done', needs_review: 'Needs review',
};

export function TodoDialog({ path, waiting, onClose }: { path: string; waiting: boolean; onClose: () => void }) {
  const [list, setList] = useState<TodoList | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const todos = list?.todos ?? [];
  const doneCount = todos.filter((todo) => todo.status === 'done').length;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<TodoList>(path, { signal: controller.signal });
        if (!controller.signal.aborted) { setList(result); setLoadError(''); }
      } catch (error) {
        if (!controller.signal.aborted) setLoadError((error as Error).message);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void load(), 1_000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, revision]);

  async function change(todo?: SessionTodo) {
    if (busy || (!todo && !prompt.trim())) return;
    setBusy(true); setError('');
    try {
      if (todo) await api(`${path}/${todo.id}`, { method: 'DELETE' });
      else {
        const prompts = list?.acceptsBatch ? prompt.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [prompt];
        await post(path, prompts.length > 1 ? { prompts } : { prompt: prompts[0] });
        setPrompt('');
      }
      setRevision((value) => value + 1);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); if (!todo) input.current?.focus(); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto p-4 sm:p-6" showCloseButton={!busy}>
      <DialogHeader className="pr-5">
        <DialogTitle>Todo list</DialogTitle>
        <DialogDescription>{todos.length ? `${doneCount} of ${todos.length} done` : 'AI runs tasks in this conversation in order.'}</DialogDescription>
      </DialogHeader>
      {(error || loadError) && <p role="alert" className="break-words text-sm text-destructive">{error || loadError}</p>}
      {!list && !loadError && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
      {todos.some((todo) => todo.status === 'needs_review') && <p role="status" className="text-sm text-muted-foreground">
        Check the task that needs review, then remove it to continue.
      </p>}
      {todos.length > 0 && <ol aria-label="Tasks" className="max-h-[min(50dvh,24rem)] divide-y overflow-y-auto">
        {todos.map((todo) => {
          const done = todo.status === 'done';
          const active = todo.status === 'sending' || todo.status === 'running';
          const review = todo.status === 'needs_review' || (todo.status === 'running' && waiting);
          const label = todo.status === 'running' && waiting ? 'Needs you' : labels[todo.status];
          return <li key={todo.id} className="flex min-w-0 items-start gap-2.5 px-0.5 py-2">
            <span role="img" aria-label={label} title={label} className={cn(
              'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border',
              done && 'border-primary bg-primary text-primary-foreground',
              review && 'border-destructive/40 text-destructive',
              !done && !review && 'text-muted-foreground',
            )}>
              {done ? <Check aria-hidden="true" className="size-3.5" />
                : review ? <CircleAlert aria-hidden="true" className="size-3.5" />
                : active ? <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> : null}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <p className={cn('whitespace-pre-wrap wrap-anywhere text-sm leading-5', done && 'text-muted-foreground line-through')}>{todo.prompt}</p>
              {(active || review) && <p aria-hidden="true" className={cn('text-xs', review ? 'text-destructive' : 'text-muted-foreground')}>{label}</p>}
              {todo.error && <p className="mt-1 break-words text-xs text-muted-foreground">{todo.error}</p>}
            </div>
            {!active && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground"
              aria-label={`Remove ${todo.prompt.slice(0, 80)}`} title="Remove task" disabled={busy} onClick={() => void change(todo)}><X /></Button>}
          </li>;
        })}
      </ol>}
      <form className={cn('space-y-2', todos.length > 0 && 'border-t pt-3')}
        onSubmit={(event) => { event.preventDefault(); void change(); }}>
        <div className="flex items-end gap-2">
          <MessageInput ref={input} aria-label="Task" placeholder="Add a task…" maxLength={200_000}
            value={prompt} onChange={(event) => setPrompt(event.target.value)} readOnly={busy} />
          <Button type="submit" size="icon-lg" aria-label="Add task" title="Add task" disabled={busy || !prompt.trim()}><Plus /></Button>
        </div>
        {list?.acceptsBatch && <p className="text-xs text-muted-foreground">Paste one task per line to add several.</p>}
      </form>
    </DialogContent>
  </Dialog>;
}
