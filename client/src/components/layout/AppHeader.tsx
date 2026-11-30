import { ArrowLeft, ArrowRight, PanelLeft, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SessionAttention } from './SessionAttention';
import { SessionTools, type SessionToolActions } from './SessionTools';
import type { SessionTarget } from '@/lib/attention';

export function SearchGateButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return <Button size="icon-sm" variant="ghost" aria-label="Search Gate" title="Search Gate (Ctrl/⌘+K)"
    aria-keyshortcuts="Control+K Meta+K" className={className} onClick={onClick}><Search /></Button>;
}

export function AppHeader({ current, onOpen, onShowSidebar, onSearch, sidebarOpen, tools, sessionTitleRef, draftServer, back, next }: {
  current: SessionTarget | null; onOpen: (serverId: string, threadId: string) => void;
  onShowSidebar: () => void; onSearch: () => void; sidebarOpen: boolean;
  tools: SessionToolActions;
  sessionTitleRef: (node: HTMLDivElement | null) => void;
  draftServer?: string;
  back?: { label: string; run: () => void }; next?: { count: number; run: () => void };
}) {
  return <header className="gate-header">
    {!sidebarOpen && <Button size="icon-sm" variant="ghost" aria-label="Open sidebar" title="Open sidebar"
      aria-controls="session-sidebar" aria-expanded={false} onClick={onShowSidebar}><PanelLeft /></Button>}
    {back && <Button size="icon-sm" variant="ghost" aria-label={back.label} title={back.label} onClick={back.run}><ArrowLeft /></Button>}
    <div ref={sessionTitleRef} className="min-w-0 flex-1">{!current && <span className="block truncate px-2 text-sm font-medium text-muted-foreground">{draftServer ?? 'Gate'}</span>}</div>
    {next && <Button size="icon-sm" variant="ghost" aria-label={`Next needs you · ${next.count}`} title={`Next needs you · ${next.count}`} onClick={next.run}><ArrowRight /></Button>}
    {!sidebarOpen && <SearchGateButton onClick={onSearch} className={back || next ? 'max-[479px]:hidden' : undefined} />}
    <SessionAttention current={current} onOpen={onOpen} />
    {current && <SessionTools {...tools} />}
  </header>;
}
