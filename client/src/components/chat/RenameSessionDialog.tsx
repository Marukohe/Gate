import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Frame } from '@/components/ui/frame';

export function RenameSessionDialog({
  open, onOpenChange, name, onNameChange, displayRename, toolName, nativeName,
  saving, offline, error, onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  onNameChange: (name: string) => void;
  displayRename: boolean;
  toolName?: string;
  nativeName?: string;
  saving: boolean;
  offline: boolean;
  error: string;
  onSave: (value: string | null) => void;
}) {
  if (!open) return null;
  return <Frame title="Rename session" size="sm" busy={saving} error={error || undefined} onClose={() => onOpenChange(false)} footer={<>
    {displayRename && nativeName && <Button type="button" size="sm" variant="ghost" className="foot-start" disabled={saving || offline} onClick={() => onSave(null)}>Use original name</Button>}
    <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
    <Button type="submit" size="sm" form="rename-form" disabled={saving || offline || !name.trim()}>{saving ? 'Saving…' : 'Save'}</Button>
  </>}>
    <form id="rename-form" onSubmit={(event) => { event.preventDefault(); onSave(name.trim()); }}>
      <label className="form-field">Name<Input value={name} onChange={(e) => onNameChange(e.target.value)} maxLength={1000} required autoFocus disabled={saving} /></label>
      <p className="field-help">{displayRename ? 'Changes the name in Gate only.' : `Also changes the name in ${toolName || 'the agent'} on that machine.`}</p>
    </form>
  </Frame>;
}
