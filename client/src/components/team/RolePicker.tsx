import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { SelectMenu } from '@/components/ui/select-menu';
import { Textarea } from '@/components/ui/textarea';
import { useTeamStore } from '@/stores/team-store';
import type { TeamRole } from '@shared/types';
import { roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { addedDuty, basicRoles, type MemberDraft, type RoleChoice } from './roster';

const workKinds = [
  { value: 'developer', label: 'Does assigned work' },
  { value: 'reviewer', label: 'Reviews the work of others' },
  { value: 'tester', label: 'Tests finished work' },
];

/** The roles a member can have. Without a member, picking one adds somebody. */
export function RolePicker({ member, index, lead, fixedLead, onPick, onClose, onClosed }: {
  member?: MemberDraft;
  /** Colour of the member, or of the one to be added. */
  index: number; lead?: MemberDraft;
  /** Nobody else can take over from the lead. */
  fixedLead?: boolean; onPick: (choice: RoleChoice) => void; onClose: () => void; onClosed?: (event: Event) => void;
}) {
  const served = useTeamStore((state) => state.roles), presets = served ?? basicRoles, presetDuty = useTeamStore((state) => state.presetDuty);
  const [custom, setCustom] = useState(false);
  const [title, setTitle] = useState(''), [duty, setDuty] = useState(member && (presetDuty ? addedDuty(member, presets) : member.ownDuty && member.duty) || '');
  const [kind, setKind] = useState<TeamRole>(member && member.role !== 'lead' ? member.role : 'developer');
  const groups = [...new Set(presets.map(({ group }) => group))];
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="team-dialog" onCloseAutoFocus={onClosed} aria-describedby={undefined}>
      <DialogTitle className="team-dialog-title">{custom ? 'Write your own role' : member ? `Role for ${member.handle || 'this member'}` : 'Add a member'}</DialogTitle>
      {custom ? <form className="space-y-4 overflow-y-auto p-4 sm:px-5" onSubmit={(event) => {
        event.preventDefault(); event.stopPropagation();
        onPick({ role: kind, title: title.trim(), duty: duty.trim(), custom: true });
      }}>
        <label className="form-field">Role<Input autoFocus required maxLength={40} pattern=".*\S.*" value={title} placeholder="Data analyst" onChange={(event) => setTitle(event.target.value)} /></label>
        <label className="form-field">Duty<Textarea aria-label="Duty" required rows={3} maxLength={500} value={duty} placeholder={presetDuty ? 'What this member does in this team (required)' : 'What this member is responsible for'} onChange={(event) => setDuty(event.target.value)} /></label>
        <label className="form-field">Part in the team<SelectMenu aria-label="Part in the team" value={kind} options={workKinds} onValueChange={(value) => setKind(value as TeamRole)} /></label>
        <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={() => setCustom(false)}>Back</Button><Button>{member ? 'Use this role' : 'Add member'}</Button></div>
      </form> : <>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-2 pb-3 sm:px-3">
          {member && !presetDuty && <DialogDescription className="px-2.5 pt-2 text-xs">{member.ownDuty ? 'The duty you wrote stays.' : 'The duty changes with the role.'}</DialogDescription>}
          {groups.map((group) => {
            const entries = presets.filter((preset) => preset.group === group && ((member && !fixedLead) || !lead || preset.role !== 'lead'));
            return entries.length > 0 && <section key={group} aria-label={group}>
              <h3 className="px-2.5 pt-3 pb-1 text-xs text-muted-foreground">{group}</h3>
              <div className="grid gap-0.5 sm:grid-cols-2">{entries.map((preset) => <button key={preset.id} type="button" className="team-role"
                aria-pressed={member ? preset.role === member.role && preset.title === roleLabel(member) : undefined}
                onClick={() => onPick({ role: preset.role, title: served && preset.title, handle: preset.handle, duty: preset.duty })}>
                <MemberAvatar member={preset} index={index} size="size-10" />
                <span className="min-w-0"><span className="block text-sm font-semibold">{preset.title}</span>
                  <span className="block text-xs text-muted-foreground">{preset.role === 'lead' && lead && lead !== member ? `${lead.handle} becomes a developer` : preset.description}</span></span>
              </button>)}</div></section>;
          })}
        </div>
        {served && <div className="border-t px-4 py-2.5 sm:px-5"><Button type="button" variant="outline" className="max-sm:w-full" onClick={() => setCustom(true)}>Write your own role</Button></div>}
      </>}
    </DialogContent></Dialog>;
}
