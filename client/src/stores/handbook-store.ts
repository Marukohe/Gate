import { create } from 'zustand';
import { saveHandbook, type HandbookEdit } from '@/components/team/handbook';
import { warnForTeamDrafts } from './team-draft-warning';
import { useTeamStore } from './team-store';

interface Editor {
  edit?: HandbookEdit & { initial: string };
  busy?: boolean;
  error?: string;
  conflict?: string;
  reference?: string;
}

// When comparing a conflict, the old draft is still at risk even before
// the user types in the new text.
const dirty = ({ edit, reference }: Editor) => reference !== undefined || edit?.draft !== edit?.initial;

export const useHandbookStore = create<{
  editors: Record<string, Editor | undefined>;
  setEditor: (id: string, editor?: Editor) => void;
  leave: (id: string) => void;
  save: (id: string, remove?: boolean) => Promise<string | undefined>;
}>((set, get) => {
  const setEditor = (id: string, editor?: Editor) => {
    const editors = { ...get().editors };
    if (editor) editors[id] = editor;
    else delete editors[id];
    warnForTeamDrafts('handbook', Object.values(editors).some(value => value && dirty(value)));
    set({ editors });
  };
  return {
    editors: {}, setEditor,
    leave(id) {
      const editor = get().editors[id];
      if (editor && !dirty(editor) && !editor.busy && !editor.error && editor.conflict === undefined) setEditor(id);
    },
    async save(id, remove = false) {
      const editor = get().editors[id];
      if (!editor?.edit || editor.busy || editor.conflict !== undefined) return 'This entry can no longer be changed.';
      // Match by object identity. A late response must never replace a newer
      // editor or resurrect one that was dropped when the team was deleted.
      const saving = { ...editor, busy: true, error: undefined };
      setEditor(id, saving);
      try {
        const result = await saveHandbook(id, editor.edit, remove);
        if (get().editors[id] !== saving) return;
        if (result) {
          setEditor(id, { ...saving, busy: false, conflict: result.conflict });
          void useTeamStore.getState().load(id);
          return 'The handbook changed. Nothing was saved. Your draft is still here.';
        }
      } catch (failure) {
        const message = (failure as Error).message || 'Could not save the handbook.';
        if (get().editors[id] === saving) setEditor(id, { ...editor, error: message });
        return message;
      }

      const refreshing = { busy: true };
      setEditor(id, refreshing);
      try {
        await useTeamStore.getState().reload(id);
        if (get().editors[id] === refreshing) setEditor(id);
      } catch {
        if (get().editors[id] === refreshing) setEditor(id, { error: 'Saved, but could not refresh the handbook. Reopen it to check the latest text.' });
      }
      return undefined;
    },
  };
});

// A deletion in another tab can reach the sidebar while this team is closed.
useTeamStore.subscribe(({ teams }, previous) => {
  if (!teams || teams === previous.teams) return;
  const { editors, setEditor } = useHandbookStore.getState();
  for (const id of Object.keys(editors)) {
    if (previous.teams?.some(team => team.id === id) && !teams.some(team => team.id === id)) setEditor(id);
  }
});
