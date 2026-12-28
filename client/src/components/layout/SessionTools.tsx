import { GitBranch, LoaderCircle, MessageCircleQuestion, PanelRight, Search, SquareTerminal } from 'lucide-react';
import { Button } from '@/components/ui/button';

export type SessionToolActions = {
  onSearch: () => void; hideSearchWhenNarrow?: boolean;
  sideChatAvailable?: boolean; sideChatOpen?: boolean; sideChatAsking?: boolean; sideChatCount?: number; onSideChat?: () => void;
  filesOpen: boolean; onFiles: () => void;
  gitOpen: boolean; onGit: () => void;
  terminalOpen: boolean; onTerminal: () => void; terminalAvailable: boolean;
};

export function SearchGateButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return <Button size="icon-sm" variant="ghost" aria-label="Search Gate" title="Search Gate (Ctrl/⌘+K)"
    aria-keyshortcuts="Control+K Meta+K" className={className} onClick={onClick}><Search /></Button>;
}

export function SessionTools({
  sideChatAvailable, sideChatOpen, sideChatAsking, sideChatCount, onSideChat,
  filesOpen, onFiles, gitOpen, onGit, terminalOpen, onTerminal, terminalAvailable, onSearch, hideSearchWhenNarrow,
}: SessionToolActions) {
  const sideChatLabel = sideChatOpen ? 'Hide side chat' : 'Open side chat';
  const filesLabel = filesOpen ? 'Hide files' : 'Open files';
  const gitLabel = gitOpen ? 'Hide Git' : 'Open Git';
  const terminalLabel = terminalOpen ? 'Hide terminal' : 'Open terminal';
  return <>
    <SearchGateButton onClick={onSearch} className={hideSearchWhenNarrow
      ? sideChatAvailable || sideChatOpen ? 'max-[379px]:hidden' : 'max-[359px]:hidden'
      : undefined} />
    {(sideChatAvailable || sideChatOpen) && onSideChat && (
      <Button size="icon-sm" variant={sideChatOpen ? 'secondary' : 'ghost'} className="relative"
        aria-label={sideChatLabel} title={`${sideChatLabel} (/btw)`}
        aria-controls="session-sidechat" aria-expanded={!!sideChatOpen} onClick={onSideChat}>
        {sideChatAsking ? <LoaderCircle className="motion-safe:animate-spin" /> : <MessageCircleQuestion />}
        {!sideChatAsking && !!sideChatCount && (
          <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground px-1 text-[9px] font-medium leading-none text-background tabular-nums">
            {sideChatCount > 9 ? '9+' : sideChatCount}
          </span>
        )}
      </Button>
    )}
    <Button size="icon-sm" variant={filesOpen ? 'secondary' : 'ghost'} aria-label={filesLabel} title={filesLabel}
      aria-controls="session-files" aria-expanded={filesOpen} onClick={onFiles}><PanelRight /></Button>
    <Button size="icon-sm" variant={gitOpen ? 'secondary' : 'ghost'} aria-label={gitLabel} title={gitLabel}
      aria-controls="session-git" aria-expanded={gitOpen} onClick={onGit}><GitBranch /></Button>
    <Button size="icon-sm" variant={terminalOpen ? 'secondary' : 'ghost'} aria-label={terminalLabel} title={terminalLabel}
      aria-controls="session-terminals" aria-expanded={terminalOpen} onClick={onTerminal} disabled={!terminalAvailable && !terminalOpen}>
      <SquareTerminal />
    </Button>
  </>;
}
