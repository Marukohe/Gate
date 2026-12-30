import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Pencil, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/frame';
import { useHandbookStore } from '@/stores/handbook-store';
import { editHandbook, editorLimit, entryCount, entryProblem, splitHandbook, type HandbookTarget } from './handbook';
import { SidePanel, type PanelPlace } from './SidePanel';

// A pending save disables the textarea, so autofocus alone cannot reveal a
// restored editor near the end of a long handbook. Scroll only on mounting.
function revealEditor(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: 'nearest' });
}

function EntryText({ body }: { body: string }) {
  const [open, setOpen] = useState(false);
  const prefix = body.match(/^([^:：，。；\n]{1,9})[:：]/u)?.[1];
  return <button type="button" className="book-entry" aria-expanded={open} onClick={() => setOpen(!open)}>
    <span>{prefix ? <><strong className="font-semibold">{prefix}</strong>{body.slice(prefix.length)}</> : body}</span>
  </button>;
}

export function HandbookPanel({ visible, id, handbook, lead, ...place }: PanelPlace & {
  visible: boolean; id: string; handbook: string; lead?: string;
}) {
  const [query, setQuery] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const state = useHandbookStore(({ editors }) => editors[id]);
  const { edit, busy, error, conflict, reference } = state ?? {};
  const { setEditor, leave, save } = useHandbookStore.getState();
  useEffect(() => () => leave(id), [id, leave]);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HandbookTarget | undefined>(undefined);
  useLayoutEffect(() => {
    if (busy && !edit) setQuery('');
    if (busy && edit) returnFocus.current = edit.target;
    if (edit || busy || returnFocus.current === undefined) return;
    const panel = content.current;
    if (panel && (document.activeElement === document.body || panel.contains(document.activeElement))) {
      const opener = panel.querySelector<HTMLButtonElement>(`[data-edit="${returnFocus.current}"]`);
      (opener ?? panel.querySelector('input'))?.focus({ preventScroll: true });
    }
    returnFocus.current = undefined;
  }, [edit, busy]);
  // Keep the list and its numbering still while editing, even if a poll
  // brings in a new copy. Closing or switching panels keeps the draft too.
  const source = edit?.before ?? handbook;
  const { preamble, rows } = useMemo(() => splitHandbook(source), [source]);
  if (!visible) return null;
  const start = (target: HandbookTarget) => {
    if (target === 'add') setQuery('');
    const initial = target === 'text' ? handbook : target === 'add' ? '' : rows[target].body;
    setEditor(id, { edit: { before: handbook, target, initial, draft: initial } });
  };
  const cancel = () => {
    returnFocus.current = edit?.target;
    setEditor(id);
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || (!edit && !query)) return;
    event.preventDefault(); event.stopPropagation();
    if (busy) return;
    if (edit) cancel(); else setQuery('');
  };
  const text = edit?.target === 'text', adding = edit?.target === 'add';
  const proposed = edit ? editHandbook(edit) : source;
  const length = (proposed ?? source).length;
  const over = length - Math.max(editorLimit, source.length);
  const problem = edit && entryProblem(edit);
  const editor = edit && <div ref={revealEditor} className="min-w-0 flex-1 space-y-2">
    {reference !== undefined && <details open><summary className="cursor-pointer text-xs">Your previous draft</summary>
      <div className="book-reference">{reference}</div></details>}
    <textarea autoFocus rows={text ? 18 : 5} className="book-input" disabled={busy}
      aria-label={text ? 'Handbook as text' : adding ? 'New entry' : `Entry ${Number(edit.target) + 1}`}
      placeholder={text ? 'Start each entry with “- ” on a new line.' : 'Write an agreement every member follows.'}
      value={edit.draft} onChange={(event) => setEditor(id, { ...state, error: undefined, edit: { ...edit, draft: event.target.value } })} />
    {problem && edit.draft && <p className="text-xs text-destructive" role="alert">{problem}</p>}
    {over > 0 && <p className="text-xs text-destructive" role="alert">Remove {over.toLocaleString('en-US')} more {over === 1 ? 'character' : 'characters'} to save.</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {conflict !== undefined && <div className="space-y-1 text-[13px]">
      <p role="alert" className="text-destructive">The handbook changed. Nothing was saved. Your draft is still here.</p>
      <Button variant="outline" size="sm" type="button" onClick={() => {
        setEditor(id, { reference: edit.draft, edit: { before: conflict, target: 'text', initial: conflict, draft: conflict } });
      }}>Edit latest text alongside draft</Button>
    </div>}
    <div className="flex flex-wrap items-center gap-1">
      <Button type="button" size="sm" disabled={busy || !!problem || over > 0 || conflict !== undefined || proposed === source} onClick={() => void save(id)}>{busy ? 'Saving…' : 'Save'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
      {!text && !adding && <Button type="button" size="sm" variant="ghost" className="ml-auto text-destructive" disabled={busy || conflict !== undefined} onClick={() => setConfirmDelete(true)}>Delete</Button>}
    </div>
  </div>;
  const needle = query.trim().toLowerCase();
  const matches = (body: string) => body.toLowerCase().includes(needle);
  const intro = preamble.trim() && matches(preamble);
  return <SidePanel title="Handbook" count={entryCount(rows.length)} {...place}
    holdsEscape={(event) => event.isComposing || (!!(edit || query) && !!content.current?.contains(event.target as Node))}>
    <div ref={content} className="team-book flex min-h-0 flex-1 flex-col" onKeyDown={escape}>
      <p className="px-4 pb-2.5 text-xs leading-[18px] text-muted-foreground">Every member follows these. {lead || 'The lead'} may edit them too.</p>
      {!text && <label className="task-find"><Search aria-hidden="true" />
        <input type="search" aria-label="Find in the handbook" placeholder="Find in the handbook" autoComplete="off" value={query}
          disabled={!!edit} onChange={(event) => setQuery(event.target.value)} /></label>}
      {!edit && error && <p role="alert" className="px-4 text-xs text-destructive">{error}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4">
        {text ? editor : <>
          {intro && <p className="py-2 text-sm whitespace-pre-wrap">{preamble}</p>}
          <ol>
            {rows.map(({ body }, i) => matches(body) && <li key={i} className="book-row">
              <span className="book-number">{i + 1}</span>
              {edit?.target === i ? editor : <>
                <EntryText body={body} />
                <Button type="button" variant="ghost" size="icon-sm" title="Edit" data-edit={i} aria-label={`Edit entry ${i + 1}`}
                  className="book-edit text-muted-foreground" disabled={!!edit || busy} onClick={() => start(i)}><Pencil /></Button>
              </>}
            </li>)}
            {adding && <li className="book-row"><span className="book-number">{rows.length + 1}</span>{editor}</li>}
          </ol>
          {!adding && !intro && !rows.some(({ body }) => matches(body)) && <p role="status" className="pt-6 text-center text-xs text-muted-foreground">
            {needle ? 'No matches in the handbook.' : 'No entries yet. Add an agreement for your team.'}</p>}
        </>}
      </div>
      <div className="border-t border-[var(--hairline)] px-4 py-2">
        <p className="text-xs text-muted-foreground tabular-nums">{length.toLocaleString('en-US')} / 20,000 characters</p>
        {!edit && <div className="-mx-3 mt-1 flex items-center justify-between">
          <Button type="button" variant="ghost" size="sm" data-edit="add" disabled={busy} onClick={() => start('add')}><Plus />Add entry</Button>
          <Button type="button" variant="ghost" size="sm" data-edit="text" disabled={busy} className="text-muted-foreground" onClick={() => start('text')}>Edit as text</Button>
        </div>}
      </div>
    </div>
    <ConfirmDialog open={confirmDelete} title="Delete this handbook entry?"
      body="Members will no longer receive this agreement on later turns."
      confirmLabel="Delete" pendingLabel="Deleting…"
      staleReason={!confirmDelete || deleting ? undefined
        : !edit || text || adding ? 'This entry is no longer open for editing.'
          : conflict !== undefined ? 'The handbook changed. Reload the latest text before deleting.' : undefined}
      onClose={() => setConfirmDelete(false)}
      onConfirm={async () => {
        setDeleting(true);
        try {
          const failure = await save(id, true);
          if (failure) throw new Error(failure);
        } finally {
          setDeleting(false);
        }
      }} />
  </SidePanel>;
}
