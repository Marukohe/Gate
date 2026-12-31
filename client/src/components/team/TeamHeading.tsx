import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlignLeft, BookOpen, Ellipsis, List, ListTodo, Pause, Play, Search, Settings2, Users } from 'lucide-react';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import type { TeamMember } from '@shared/types';
import { MemberAvatar } from './MemberAvatar';
import type { PanelName } from './use-side-panel';

export type HeadingButton = PanelName | 'more' | 'settings';

/** The team's name and everything that concerns the whole team, drawn in the header of the page. On phones the rarer ones are in a menu. */
export function TeamHeading({ paused, tasks, faces, working, order, backlog, panel, simple, savingSimple, unsaved, onPanel, onSimple, onPause, onSettings, onSearch, buttonRef }: {
  paused: boolean;
  /** The number of open tasks and backlog entries. A server without a backlog has none. */
  tasks: number; backlog?: number;
  faces: TeamMember[]; working: number; order: Map<string, number>;
  panel: PanelName | null; simple: boolean; savingSimple: boolean;
  /** Changes to the settings wait there to be saved. */
  unsaved: boolean;
  onPanel: (panel: PanelName) => void; onSimple: () => void; onPause: () => void; onSettings: () => void; onSearch?: () => void;
  buttonRef: (name: HeadingButton, node: HTMLButtonElement | null) => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const membersRef = useRef<HTMLButtonElement | null>(null);
  const tasksRef = useRef<HTMLButtonElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [hiddenInMenu, setHiddenInMenu] = useState({ members: false, tasks: false });

  // If a focused header button is hidden by a font-size or width change, keep focus in the toolbar instead of dropping to body.
  useEffect(() => {
    const toolbar = toolbarRef.current;
    const header = toolbar?.closest<HTMLElement>('.gate-header');
    if (!toolbar || !header) return;
    let lastFocused: HTMLElement | null = null;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && header.contains(target) && target.matches('button')) lastFocused = target;
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.relatedTarget || (target && target.getClientRects().length > 0)) lastFocused = null;
    };
    const recoverFocus = () => {
      if (!moreRef.current?.getClientRects().length) {
        const hadMenuFocus = !!document.activeElement?.closest('.team-menu');
        setMenuOpen(false);
        if (hadMenuFocus) {
          const fallback = [...toolbar.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.getClientRects().length > 0);
          lastFocused = fallback ?? null;
          fallback?.focus({ preventScroll: true });
          return;
        }
      }
      if (!lastFocused || !lastFocused.isConnected || lastFocused.getClientRects().length > 0) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== lastFocused) { lastFocused = null; return; }
      const fallback = (moreRef.current?.getClientRects().length ? moreRef.current : null)
        ?? [...toolbar.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.getClientRects().length > 0);
      lastFocused = fallback ?? null;
      fallback?.focus({ preventScroll: true });
    };
    header.addEventListener('focusin', onFocusIn);
    header.addEventListener('focusout', onFocusOut);
    const observer = new ResizeObserver(recoverFocus);
    observer.observe(header);
    observer.observe(toolbar);
    return () => {
      header.removeEventListener('focusin', onFocusIn);
      header.removeEventListener('focusout', onFocusOut);
      observer.disconnect();
    };
  }, []);

  const setRef = (id: HeadingButton, node: HTMLButtonElement | null) => {
    if (id === 'members') membersRef.current = node;
    else if (id === 'tasks') tasksRef.current = node;
    else if (id === 'more') moreRef.current = node;
    buttonRef(id, node);
  };
  const tool = (id: PanelName, label: string, says: string, content: ReactNode, className = '') =>
    <button ref={(node) => setRef(id, node)} type="button" className={`team-tool ${className}`} aria-label={says} title={label} aria-expanded={panel === id} onClick={() => onPanel(id)}>{content}</button>;
  const pause = paused ? 'Resume team' : 'Pause team';
  return <div ref={toolbarRef} className="team-toolbar" role="group" aria-label="Team tools">
    {tool('members', 'Members', `Members${working ? `, ${working} working` : ''}`, <>
      <span className="team-faces">{faces.map((member) => <MemberAvatar key={member.id} member={member} index={order.get(member.id)} size="size-5" />)}</span>
      {working > 0 && <span className="team-tool-wide gap-1 tabular-nums">{working}<span className="team-tool-full">working</span></span>}</>, 'team-tool-members')}
    {tool('tasks', 'Tasks', `Tasks${tasks ? `, ${tasks} open` : ''}`, <><List aria-hidden="true" className="team-tool-icon" />Tasks{tasks > 0 && <span className="team-tool-count">{tasks}</span>}</>, 'team-tool-tasks')}
    {backlog !== undefined && tool('backlog', 'Backlog', `Backlog${backlog ? `, ${backlog} open` : ''}`, <><ListTodo aria-hidden="true" className="team-tool-icon" />Backlog{backlog > 0 && <span className="team-tool-count">{backlog}</span>}</>, 'team-tool-wide')}
    {tool('handbook', 'Handbook', 'Handbook', <><BookOpen aria-hidden="true" className="size-4" /><span className="team-tool-full">Handbook</span></>, 'team-tool-wide')}
    <span aria-hidden="true" className="team-tool-wide mx-1 h-4.5 border-l" />
    <button type="button" className="team-tool team-simple team-tool-wide" aria-pressed={simple} aria-label="Simple mode" title={simple ? 'Show work details' : 'Hide work details'} disabled={savingSimple} onClick={onSimple}>
      Simple<span aria-hidden="true" className="team-switch" /></button>
    <button type="button" className="team-tool team-tool-wide" aria-label={pause} title={pause} onClick={onPause}>{paused ? <><Play aria-hidden="true" className="size-4" /><span className="team-tool-resume">Resume</span></> : <Pause aria-hidden="true" className="size-4" />}</button>
    <button ref={(node) => setRef('settings', node)} type="button" className="team-tool team-tool-wide" aria-label={unsaved ? 'Team settings, unsaved changes' : 'Team settings'} title={unsaved ? 'Team settings · unsaved changes' : 'Team settings'} onClick={onSettings}>
      <Settings2 aria-hidden="true" className="size-4" />{unsaved && <span aria-hidden="true" className="team-unsaved" />}</button>
    <Menu open={menuOpen} onOpenChange={(open) => {
      if (open) {
        setHiddenInMenu({
          members: !membersRef.current?.getClientRects().length,
          tasks: !tasksRef.current?.getClientRects().length,
        });
      }
      setMenuOpen(open);
    }}><MenuTrigger asChild><button ref={(node) => setRef('more', node)} type="button" className="team-tool team-tool-more" aria-label="More team actions" title="More"><Ellipsis aria-hidden="true" className="size-5" /></button></MenuTrigger>
      <MenuContent align="end" className="team-menu">
        {hiddenInMenu.members && <MenuItem onSelect={() => onPanel('members')}><Users />Members{working > 0 && <small>{working} working</small>}</MenuItem>}
        {hiddenInMenu.tasks && <MenuItem onSelect={() => onPanel('tasks')}><List />Tasks{tasks > 0 && <small>{tasks}</small>}</MenuItem>}
        {backlog !== undefined && <MenuItem onSelect={() => onPanel('backlog')}><ListTodo />Backlog{backlog > 0 && <small>{backlog}</small>}</MenuItem>}
        <MenuItem onSelect={() => onPanel('handbook')}><BookOpen />Handbook</MenuItem>
        <MenuItem disabled={savingSimple} onSelect={onSimple}><AlignLeft />Simple mode<small>{simple ? 'On' : 'Off'}</small></MenuItem>
        <MenuItem onSelect={onPause}>{paused ? <Play /> : <Pause />}{pause}</MenuItem>
        <MenuItem onSelect={onSettings}><Settings2 />Team settings{unsaved && <small>Unsaved</small>}</MenuItem>
        {onSearch && <MenuItem onSelect={onSearch}><Search />Search</MenuItem>}
      </MenuContent></Menu>
  </div>;
}
