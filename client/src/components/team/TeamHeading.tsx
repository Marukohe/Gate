import type { ReactNode } from 'react';
import { AlignLeft, BookOpen, Ellipsis, List, ListTodo, Pause, Play, Search, Settings2 } from 'lucide-react';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import type { TeamMember } from '@shared/types';
import { MemberAvatar } from './MemberAvatar';
import type { PanelName } from './use-side-panel';

export type HeadingButton = PanelName | 'more' | 'settings';

/** The team's name and everything that concerns the whole team, drawn in the header of the page. On phones the rarer ones are in a menu. */
export function TeamHeading({ paused, tasks, faces, working, order, backlog, handbook, panel, simple, savingSimple, unsaved, onPanel, onSimple, onPause, onSettings, onSearch, buttonRef }: {
  paused: boolean;
  /** The number of open tasks and backlog entries. A server without a backlog has none. */
  tasks: number; backlog?: number; handbook: () => void;
  faces: TeamMember[]; working: number; order: Map<string, number>;
  panel: PanelName | null; simple: boolean; savingSimple: boolean;
  /** Changes to the settings wait there to be saved. */
  unsaved: boolean;
  onPanel: (panel: PanelName) => void; onSimple: () => void; onPause: () => void; onSettings: () => void; onSearch?: () => void;
  buttonRef: (name: HeadingButton, node: HTMLButtonElement | null) => void;
}) {
  const tool = (id: PanelName, label: string, says: string, content: ReactNode, className = '', onClick = () => onPanel(id)) =>
    <button ref={(node) => buttonRef(id, node)} type="button" className={`team-tool ${className}`} aria-label={says} title={label} aria-expanded={panel === id} onClick={onClick}>{content}</button>;
  const pause = paused ? 'Resume team' : 'Pause team';
  return <div className="team-toolbar" role="group" aria-label="Team tools">
    {tool('tasks', 'Tasks', `Tasks${tasks ? `, ${tasks} open` : ''}`, <><List aria-hidden="true" className="team-tool-icon" />Tasks{tasks > 0 && <span className="team-tool-count">{tasks}</span>}</>)}
    {tool('members', 'Members', `Members${working ? `, ${working} working` : ''}`, <>
      <span className="team-faces">{faces.map((member) => <MemberAvatar key={member.id} member={member} index={order.get(member.id)} size="size-5" />)}</span>
      {working > 0 && <span className="team-tool-wide gap-1 tabular-nums">{working}<span className="team-tool-full">working</span></span>}</>)}
    {backlog !== undefined && tool('backlog', 'Backlog', `Backlog${backlog ? `, ${backlog} open` : ''}`, <><ListTodo aria-hidden="true" className="team-tool-icon" />Backlog{backlog > 0 && <span className="team-tool-count">{backlog}</span>}</>, 'team-tool-wide')}
    {tool('handbook', 'Handbook', 'Handbook', <><BookOpen aria-hidden="true" className="size-4" /><span className="team-tool-full">Handbook</span></>, 'team-tool-wide', handbook)}
    <span aria-hidden="true" className="team-tool-wide mx-1 h-4.5 border-l" />
    <button type="button" className="team-tool team-simple team-tool-wide" aria-pressed={simple} aria-label="Simple mode" title={simple ? 'Show work details' : 'Hide work details'} disabled={savingSimple} onClick={onSimple}>
      Simple<span aria-hidden="true" className="team-switch" /></button>
    <button type="button" className="team-tool team-tool-wide" aria-label={pause} title={pause} onClick={onPause}>{paused ? <><Play aria-hidden="true" className="size-4" />Resume</> : <Pause aria-hidden="true" className="size-4" />}</button>
    <button ref={(node) => buttonRef('settings', node)} type="button" className="team-tool team-tool-wide" aria-label={unsaved ? 'Team settings, unsaved changes' : 'Team settings'} title={unsaved ? 'Team settings · unsaved changes' : 'Team settings'} onClick={onSettings}>
      <Settings2 aria-hidden="true" className="size-4" />{unsaved && <span aria-hidden="true" className="team-unsaved" />}</button>
    <Menu><MenuTrigger asChild><button ref={(node) => buttonRef('more', node)} type="button" className="team-tool team-tool-more" aria-label="More team actions" title="More"><Ellipsis aria-hidden="true" className="size-5" /></button></MenuTrigger>
      <MenuContent align="end" className="team-menu">
        {backlog !== undefined && <MenuItem onSelect={() => onPanel('backlog')}><ListTodo />Backlog{backlog > 0 && <small>{backlog}</small>}</MenuItem>}
        <MenuItem onSelect={handbook}><BookOpen />Handbook</MenuItem>
        <MenuItem disabled={savingSimple} onSelect={onSimple}><AlignLeft />Simple mode<small>{simple ? 'On' : 'Off'}</small></MenuItem>
        <MenuItem onSelect={onPause}>{paused ? <Play /> : <Pause />}{pause}</MenuItem>
        <MenuItem onSelect={onSettings}><Settings2 />Team settings{unsaved && <small>Unsaved</small>}</MenuItem>
        {onSearch && <MenuItem onSelect={onSearch}><Search />Search</MenuItem>}
      </MenuContent></Menu>
  </div>;
}
