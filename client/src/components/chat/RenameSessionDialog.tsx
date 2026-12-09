import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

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
  return <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Rename session</DialogTitle>
        <DialogDescription>
          {displayRename ? 'Changes the name shown in Gate.' : `Saved in ${toolName || 'the agent'} and shared with your terminal.`}
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); onSave(name.trim()); }} className="space-y-4">
        <label className="form-field">Session name<Input value={name} onChange={(e) => onNameChange(e.target.value)}
          maxLength={1000} required autoFocus disabled={saving} /></label>
        {displayRename && nativeName && <Button type="button" variant="link" size="sm" className="h-auto p-0"
          disabled={saving || offline} onClick={() => onSave(null)}>Use original name</Button>}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" disabled={saving || offline || !name.trim()}>{saving ? 'Saving…' : 'Save name'}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
