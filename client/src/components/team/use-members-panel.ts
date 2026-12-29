import { useCallback, useState } from 'react';

const PANEL = 'gate-team-members';
/** Whether the panel fits beside the chat and is open, and whose details it shows. The choice is kept only for the panel beside the chat. */
export function useMembersPanel(pane: number) {
  const [choice, setChoice] = useState(() => localStorage.getItem(PANEL)), [sheet, setSheet] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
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
  /** Opens the panel at a member, with the details of that member or with all of them closed. */
  const show = (id: string, details: boolean) => { setOpened(details ? id : null); setTarget({ id }); setOpen(true); };
  return { docked, open, setOpen, show, opened, setOpened, target, reached, reset };
}
