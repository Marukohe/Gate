import { useCallback, useState } from 'react';
import type { TeamActivity } from '@shared/types';

/** The member with open details, and the waiting turn they were opened from. */
export interface OpenedMember { id: string; queued?: TeamActivity }

const PANEL = 'gate-team-members';
/** Whether the panel fits beside the chat and is open, and whose details it shows. The choice is kept only for the panel beside the chat. */
export function useMembersPanel(pane: number) {
  const [choice, setChoice] = useState(() => localStorage.getItem(PANEL)), [sheet, setSheet] = useState(false);
  const [opened, setOpened] = useState<OpenedMember | null>(null);
  // The member to scroll to and focus, once.
  const [target, setTarget] = useState<{ id: string } | null>(null);
  const docked = pane >= 800;
  if (docked && sheet) setSheet(false);
  const open = docked ? choice ? choice === 'open' : pane >= 1000 : sheet;
  const reset = useCallback(() => { setOpened(null); setTarget(null); }, []);
  const reached = useCallback(() => setTarget(null), []);
  const setOpen = (next: boolean) => {
    if (!next) reset();
    if (!docked) { setSheet(next); return; }
    localStorage.setItem(PANEL, next ? 'open' : 'closed');
    setChoice(next ? 'open' : 'closed');
  };
  /** Opens the panel at a member, with the details for a row of the chat or with all of them closed. */
  const show = (id: string, entry?: TeamActivity) => { setOpened(entry ? { id, queued: entry.state === 'queued' ? entry : undefined } : null); setTarget({ id }); setOpen(true); };
  return { docked, open, setOpen, show, opened, setOpened, target, reached, reset };
}
