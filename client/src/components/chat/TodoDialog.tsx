import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { api, post } from '@/lib/api';
import type { SessionTodo } from '../../../../server/src/types';

const labels: Record<SessionTodo['status'], string> = {
  queued: 'Queued', sending: 'Starting', running: 'Running', done: 'Done', needs_review: 'Needs review',
};

export function TodoDialog({ path, waiting, onClose }: { path: string; waiting: boolean; onClose: () => void }) {
  const [todos, setTodos] = useState<SessionTodo[] | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<{ todos: SessionTodo[] }>(path, { signal: controller.signal });
        if (!controller.signal.aborted) { setTodos(result.todos); setLoadError(''); }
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
      else { await post(path, { prompt }); setPrompt(''); }
      setRevision((value) => value + 1);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto p-4 sm:p-6" showCloseButton={!busy}>
      <DialogHeader className="pr-5">
        <DialogTitle>Todo list</DialogTitle>
        <DialogDescription>Tasks run in this conversation, one at a time.</DialogDescription>
      </DialogHeader>
      {(error || loadError) && <p role="alert" className="break-words text-sm text-destructive">{error || loadError}</p>}
      <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void change(); }}>
        <Textarea aria-label="Task" placeholder="Describe the next task…" rows={2} maxLength={200_000}
          className="max-h-32 min-h-14 resize-none" value={prompt} onChange={(event) => setPrompt(event.target.value)} disabled={busy} />
        <div className="flex justify-end">
          <Button type="submit" disabled={busy || !prompt.trim()} size="sm">Add task</Button>
        </div>
      </form>
      {!todos && !loadError && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
      {todos?.some((todo) => todo.status === 'needs_review') && <p role="status" className="text-sm text-muted-foreground">
        Check the task that needs review, then remove it to continue.
      </p>}
      {!!todos?.length && <ol aria-label="Tasks" className="max-h-[min(50dvh,24rem)] space-y-2 overflow-y-auto">
        {todos.map((todo) => <li key={todo.id} className="rounded-lg border p-3">
          <div className="flex min-w-0 items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="whitespace-pre-wrap break-words text-sm">{todo.prompt}</p>
              <p className={`mt-1 text-xs ${todo.status === 'needs_review' ? 'text-destructive' : 'text-muted-foreground'}`}>
                {todo.status === 'running' && waiting ? 'Needs you' : labels[todo.status]}
              </p>
            </div>
            {todo.status !== 'sending' && todo.status !== 'running' && <Button type="button" variant="ghost" size="icon-xs"
              aria-label={`Remove ${todo.prompt.slice(0, 80)}`} title="Remove task" disabled={busy} onClick={() => void change(todo)}><X /></Button>}
          </div>
          {todo.error && <p className="mt-1 break-words text-xs text-muted-foreground">{todo.error}</p>}
        </li>)}
      </ol>}
    </DialogContent>
  </Dialog>;
}
