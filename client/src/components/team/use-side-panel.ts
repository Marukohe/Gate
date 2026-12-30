import { useCallback, useState } from 'react';
import type { TeamActivity } from '@shared/types';

/** The member with open details, and the waiting turn they were opened from. */
export interface OpenedMember { id: string; queued?: TeamActivity }

/** Everything that uses the place beside the chat. One of them at a time. */
const panels = ['tasks', 'members', 'backlog', 'handbook'] as const;
export type PanelName = (typeof panels)[number];

const PANEL = 'gate-team-panel', MEMBERS = 'gate-team-members';
const isPanel = (value: string | null): value is PanelName => panels.some((name) => name === value);
function savedChoice() {
  const saved = localStorage.getItem(PANEL);
  if (saved) return saved;
  // Before there were several panels, only the members had a saved choice.
  const members = localStorage.getItem(MEMBERS);
  return members && (members === 'open' ? 'members' : 'none');
}

/** Which panel is open, and whether it fits beside the chat. The choice is kept only for the place beside the chat, not for the sheet. */
export function useSidePanel(pane: number) {
  const [choice, setChoice] = useState(savedChoice), [sheet, setSheet] = useState<PanelName | null>(null);
  // Only a panel that the user has just opened may take the focus, not one that was there from the start.
  const [fresh, setFresh] = useState(false);
  const [opened, setOpened] = useState<OpenedMember | null>(null);
  // The member to scroll to and focus, once.
  const [target, setTarget] = useState<{ id: string } | null>(null);
  const docked = pane >= 800;
  const [wasDocked, setWasDocked] = useState(docked);
  if (docked !== wasDocked) {
    setWasDocked(docked);
    if (!docked && fresh && isPanel(choice)) setSheet(choice);
    else if (docked && sheet) { setChoice(sheet); setSheet(null); }
  }
  const name = !docked ? sheet : choice ? isPanel(choice) ? choice : null : pane >= 1000 ? 'members' : null;
  const reset = useCallback(() => { setOpened(null); setTarget(null); }, []);
  const reached = useCallback(() => setTarget(null), []);
  const open = (next: PanelName | null) => {
    if (next !== 'members') reset();
    setFresh(!!next);
    if (!docked) { setSheet(next); return; }
    localStorage.setItem(PANEL, next ?? 'none');
    setChoice(next ?? 'none');
  };
  /** Opens the members at one of them, with the details for a row of the chat or with all of them closed. */
  const show = (id: string, entry?: TeamActivity) => { setOpened(entry ? { id, queued: entry.state === 'queued' ? entry : undefined } : null); setTarget({ id }); open('members'); };
  return { docked, name, open, fresh, show, opened, setOpened, target, reached, reset };
}
