import { useState } from 'react';

const PANEL = 'gate-team-members';
/** Whether the panel fits beside the chat and is open. The choice is kept only for the panel beside the chat. */
export function useMembersPanel(pane: number) {
  const [choice, setChoice] = useState(() => localStorage.getItem(PANEL)), [sheet, setSheet] = useState(false);
  const docked = pane >= 800;
  if (docked && sheet) setSheet(false);
  const open = docked ? choice ? choice === 'open' : pane >= 1000 : sheet;
  const setOpen = (next: boolean) => {
    if (!docked) { setSheet(next); return; }
    localStorage.setItem(PANEL, next ? 'open' : 'closed');
    setChoice(next ? 'open' : 'closed');
  };
  return { docked, open, setOpen };
}
