import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, CircleAlert, FileText, Paperclip, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/frame';
import { api, post } from '@/lib/api';
import {
  clipboardFiles,
  formatFileSize,
  readFileBase64,
  readImages,
  stageFiles,
  type FileAttachment,
  type ImageAttachment,
} from '@/lib/image-attachments';
import { cn } from '@/lib/utils';
import { IMAGE_TYPES } from '@shared/images';
import type { SessionTodo } from '@shared/types';
import { MessageInput } from './MessageInput';

type TodoList = { todos: SessionTodo[]; acceptsBatch?: boolean };

const labels: Record<SessionTodo['status'], string> = {
  queued: 'Queued', sending: 'Starting', running: 'Running', done: 'Done', needs_review: 'Needs review',
};

export function TodoDialog({ path, uploadPath, supportsImages = true, waiting, onClose }: {
  path: string; uploadPath: string; supportsImages?: boolean; waiting: boolean; onClose: () => void;
}) {
  const [list, setList] = useState<TodoList | null>(null);
  const [prompt, setPrompt] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<FileAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const todos = list?.todos ?? [];
  const doneCount = todos.filter((todo) => todo.status === 'done').length;
  const hasAttachments = images.length > 0 || attachedFiles.length > 0;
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

  const attach = useCallback(async (files: File[]) => {
    if (!files.length || busy) return;
    setError('');
    const imageFiles = supportsImages ? files.filter((file) => IMAGE_TYPES.includes(file.type)) : [];
    const otherFiles = supportsImages ? files.filter((file) => !IMAGE_TYPES.includes(file.type)) : files;
    try {
      const nextImages = imageFiles.length ? await readImages(imageFiles, images) : [];
      const nextFiles = otherFiles.length ? stageFiles(otherFiles, attachedFiles) : [];
      if (nextImages.length) setImages((current) => [...current, ...nextImages]);
      if (nextFiles.length) setAttachedFiles((current) => [...current, ...nextFiles]);
    } catch (attachError) {
      setError((attachError as Error).message);
    }
  }, [attachedFiles, busy, images, supportsImages]);

  async function change(todo?: SessionTodo) {
    if (busy || (!todo && !prompt.trim() && !hasAttachments)) return;
    setBusy(true); setError('');
    try {
      if (todo) await api(`${path}/${todo.id}`, { method: 'DELETE' });
      else {
        let taskPrompt = prompt;
        const uploaded: { path: string; name: string }[] = [];
        for (const entry of attachedFiles) {
          const data = await readFileBase64(entry.file);
          uploaded.push(await post<{ path: string; name: string }>(uploadPath, { name: entry.name, data }));
        }
        if (uploaded.length) {
          const fileList = uploaded.map((item) => `- ${item.path} (${item.name})`).join('\n');
          taskPrompt = prompt.trim() ? `${prompt}\n\nAttached files:\n${fileList}` : `Attached files:\n${fileList}`;
        }
        if (images.length || uploaded.length) {
          await post(path, { prompt: taskPrompt, ...(images.length ? { images: images.map((img) => img.url) } : {}) });
        } else {
          const prompts = list?.acceptsBatch ? prompt.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [prompt];
          await post(path, prompts.length > 1 ? { prompts } : { prompt: prompts[0] });
        }
        setPrompt('');
        setImages([]);
        setAttachedFiles([]);
      }
      setRevision((value) => value + 1);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); if (!todo) input.current?.focus(); }
  }

  return <Frame title="Todo list" note={todos.length ? `${doneCount} of ${todos.length} done` : undefined} about="The agent works through these tasks in order." busy={busy} error={error || loadError || undefined} onClose={onClose}
      onPaste={(event) => {
        const files = clipboardFiles(event.clipboardData);
        if (!files.length) return;
        event.preventDefault();
        void attach(files);
      }}
      onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={(event) => { event.preventDefault(); void attach(Array.from(event.dataTransfer.files)); }}
      footer={<form className="min-w-0 flex-1 space-y-1.5" onSubmit={(event) => { event.preventDefault(); void change(); }}>
        {hasAttachments && <div aria-label="Task attachments" className="flex items-center gap-2 overflow-x-auto py-1">
          {images.map((image) => <div key={image.id} className="relative shrink-0 rounded-lg border bg-muted/30 p-1" title={image.name}>
            <img src={image.url} alt={image.name} className="size-14 rounded object-contain" />
            <button type="button" aria-label={`Remove ${image.name}`} disabled={busy}
              onClick={() => setImages((current) => current.filter((entry) => entry.id !== image.id))}
              className="absolute right-0 top-0 rounded-full border bg-background p-0.5 shadow-sm focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button>
          </div>)}
          {attachedFiles.map((entry) => <div key={entry.id} className="flex max-w-48 shrink-0 items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-1.5 text-xs" title={entry.name}>
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{entry.name}</p>
              <p className="text-[11px] text-muted-foreground tabular-nums">{formatFileSize(entry.size)}</p>
            </div>
            <button type="button" aria-label={`Remove ${entry.name}`} disabled={busy}
              onClick={() => setAttachedFiles((current) => current.filter((item) => item.id !== entry.id))}
              className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button>
          </div>)}
        </div>}
        <div className="chat-compose compose-line">
          <input ref={fileInput} type="file" aria-label="Task attachment files" multiple hidden
            onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
          <Button type="button" size="icon-sm" variant="ghost" className="compose-attach" aria-label="Attach files" title="Attach files or images (or paste / drop)"
            disabled={busy} onClick={() => fileInput.current?.click()}><Paperclip /></Button>
          <MessageInput ref={input} className="chat-text" aria-label="Task" placeholder={list?.acceptsBatch ? 'Add tasks, one per line' : 'Add a task'} maxLength={200_000}
            value={prompt} onChange={(event) => setPrompt(event.target.value)} readOnly={busy} />
          <Button type="submit" size="icon-sm" aria-label="Add task" title="Add task" disabled={busy || (!prompt.trim() && !hasAttachments)}><ArrowUp /></Button>
        </div>
        {hasAttachments && <p className="field-help">Attachments go with this one task.</p>}
      </form>}>
      {!list && !loadError && <p role="status" className="field-help py-6 text-center">Loading tasks…</p>}
      {todos.some((todo) => todo.status === 'needs_review') && <p role="status" className="field-help py-2">Check the task that needs review, then remove it to continue.</p>}
      {list && !todos.length && <div className="gate-none"><h3>Nothing queued</h3><p>Add tasks here and the agent works through them one after another in this conversation.</p></div>}
      {todos.length > 0 && <ol aria-label="Tasks" className="gate-rows">
        {todos.map((todo) => {
          const done = todo.status === 'done';
          const active = todo.status === 'sending' || todo.status === 'running';
          const review = todo.status === 'needs_review' || (todo.status === 'running' && waiting);
          const label = todo.status === 'running' && waiting ? 'Needs you' : labels[todo.status];
          const removeLabel = (todo.prompt || `${todo.images?.length ?? 0} attached image${todo.images?.length === 1 ? '' : 's'}`).slice(0, 80);
          return <li key={todo.id} className="flex min-w-0 items-start gap-2.5 py-2.5">
            <span role="img" aria-label={label} title={label} className={cn(
              'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/50',
              done && 'border-transparent! bg-muted text-muted-foreground',
              review && 'border-transparent! text-(--status-waiting)',
              active && !review && 'border-(--status-running)',
            )}>
              {done ? <Check aria-hidden="true" className="size-3" />
                : review ? <CircleAlert aria-hidden="true" className="size-3.5" />
                : active ? <span aria-hidden="true" className="size-1.5 rounded-full bg-(--status-running)" /> : null}
            </span>
            <div className="min-w-0 flex-1">
              {todo.prompt && <p className={cn('whitespace-pre-wrap wrap-anywhere text-[13px] leading-5', done && 'text-muted-foreground')}>{todo.prompt}</p>}
              {!!todo.images?.length && <div className={cn('flex flex-wrap gap-1.5', todo.prompt && 'mt-1.5')}>
                {todo.images.map((url, index) => <img key={index} src={url} alt={`Task attachment ${index + 1}`}
                  className={cn('size-12 rounded border bg-muted/30 object-contain', done && 'opacity-60')} />)}
              </div>}
              {(active || review) && <p aria-hidden="true" className={cn('text-xs', review ? 'text-(--status-waiting)' : 'text-muted-foreground')}>{label}</p>}
              {todo.error && <p className="mt-1 break-words text-xs text-muted-foreground">{todo.error}</p>}
            </div>
            {!active && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground"
              aria-label={`Remove ${removeLabel}`} title="Remove task" disabled={busy} onClick={() => void change(todo)}><X /></Button>}
          </li>;
        })}
      </ol>}
  </Frame>;
}
