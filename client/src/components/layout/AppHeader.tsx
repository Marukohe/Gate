import { memo } from 'react';
import { ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SessionAttention } from './SessionAttention';
import { SearchGateButton, SessionTools, type SessionToolActions } from './SessionTools';
import type { SessionTarget } from '@/lib/attention';

export const AppHeader = memo(function AppHeader({ current, onOpen, onOpenTeam, onShowSidebar, sidebarOpen, tools, sessionTitleRef, draftServer, team, creatingTeam, back, next }: {
  current: SessionTarget | null; onOpen: (serverId: string, threadId: string) => void; onOpenTeam: (id: string) => void;
  onShowSidebar: () => void; sidebarOpen: boolean;
  tools: SessionToolActions;
  sessionTitleRef: (node: HTMLDivElement | null) => void;
  draftServer?: string;
  /** The name of the open team, which the team page draws again together with its tools. */
  team?: string;
  /** The page for a new team is open. */
  creatingTeam?: boolean;
  /** `text` names the destination where there is room. */
  back?: { label: string; text?: string; run: () => void }; next?: { count: number; run: () => void };
}) {
  return <header className="gate-header" data-team={team ? '' : undefined}>
    {!sidebarOpen && <Button size="icon-sm" variant="ghost" aria-label="Open sidebar" title="Open sidebar"
      aria-controls="session-sidebar" aria-expanded={false} onClick={onShowSidebar}><PanelLeft /></Button>}
    {back && <Button size="icon-sm" variant="ghost" aria-label={back.label} title={back.label} onClick={back.run}
      className={back.text ? '@lg/session-heading:w-auto @lg/session-heading:max-w-40 @lg/session-heading:shrink-0 @lg/session-heading:gap-1 @lg/session-heading:px-2' : undefined}><ArrowLeft />
      {back.text && <span className="hidden min-w-0 truncate @lg/session-heading:inline">{back.text}</span>}</Button>}
    <div ref={sessionTitleRef} className={current ? '@container/title min-w-0 flex-1' : 'min-w-0 flex-1'}>{!current && (team ? <span className="gate-title team-title block">{team}</span>
      : creatingTeam ? <span className="team-title block">New team</span> : <span className="block truncate px-2 text-sm font-medium text-muted-foreground">{draftServer ?? 'Gate'}</span>)}</div>
    {next && <Button size="icon-sm" variant="ghost" aria-label={`Next needs you · ${next.count}`} title={`Next needs you · ${next.count}`} onClick={next.run}><ArrowRight /></Button>}
    <SessionAttention current={current} onOpen={onOpen} onOpenTeam={onOpenTeam} />
    {current ? <SessionTools {...tools} hideSearchWhenNarrow={Boolean(back || next)} /> : <SearchGateButton onClick={tools.onSearch} />}
  </header>;
});
