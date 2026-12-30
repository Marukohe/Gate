import { memo } from 'react';
import { createPortal } from 'react-dom';
import { Popover } from 'radix-ui';
import { ChevronDown, FileInput, GitFork, ListTodo, LoaderCircle, Pencil, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SessionPinButton } from '@/components/monitor/SessionPinButton';
import { labels } from '@/lib/session';
import { findSession, updateFirst } from '@/lib/team-sessions';
import { focusMovedOn } from '@/lib/utils';
import { useMonitorStore } from '@/stores/monitor-store';
import { useTeamStore } from '@/stores/team-store';
import type { SessionDetail } from '@shared/types';

interface SessionHeaderProps {
  target: HTMLElement | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: SessionDetail | null;
  offline: boolean;
  serverName: string;
  sessionKeyValue: string;
  canRename: boolean;
  savingName: boolean;
  handoff: { busy?: 'fork' | 'continue'; error?: string };
  onFork: () => void;
  onContinue: () => void;
  /** Missing while the conversation belongs to a team. */
  onStartTeam?: () => void;
  onOpenTodos: () => void;
  onOpenRename: () => void;
}

export const SessionHeader = memo(function SessionHeader({
  target, open, onOpenChange, detail, offline, serverName, sessionKeyValue,
  canRename, savingName, handoff, onFork, onContinue, onStartTeam, onOpenTodos, onOpenRename,
}: SessionHeaderProps) {
  // A pin of a team session would not show, since the sidebar lists its team instead.
  const inTeam = useMonitorStore((state) => {
    const [serverId, threadId] = JSON.parse(sessionKeyValue) as [string, string];
    return !!findSession(state.servers, { serverId, threadId })?.teamId;
  });
  const canLead = useTeamStore((state) => state.leadSession);
  if (!target || !detail) return null;
  const capabilities = detail?.capabilities;
  return createPortal(<Popover.Root open={open} onOpenChange={onOpenChange}>
    <div className="relative flex min-w-0 items-center gap-1.5 rounded-md px-1 py-1.5 @max-[55px]/title:gap-0.5 @max-[55px]/title:px-0">
      <span aria-hidden="true" className={`monitor-dot monitor-${offline ? 'unknown' : detail?.session.state ?? 'unknown'}`} />
      <h1 className="min-w-0 truncate text-sm font-semibold @max-[42px]/title:sr-only">{detail?.session.name ?? 'Session'}</h1>
      <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      <Popover.Trigger asChild><button type="button" aria-label="Session details" title={`${serverName} · ${detail?.session.cwd ?? ''}`}
        className="absolute inset-0 rounded-md hover:bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring" /></Popover.Trigger>
    </div>
    <Popover.Portal><Popover.Content align="start" sideOffset={10} collisionPadding={16} aria-label="Session details"
      onCloseAutoFocus={(event) => { if (focusMovedOn(event)) event.preventDefault(); }}
      className="z-50 w-[min(24rem,calc(100vw-2rem))] space-y-3 rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 break-words text-sm font-semibold">{detail?.session.name ?? 'Session'}</p>
        {!inTeam && <SessionPinButton sessionKey={sessionKeyValue} disabled={!detail} />}
      </div>
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted-foreground">Server</dt><dd className="mt-1 break-words">{serverName}</dd></div>
        <div><dt className="text-muted-foreground">Working directory</dt><dd className="mt-1 break-all">{detail?.session.cwd || 'Loading…'}</dd></div>
        <div><dt className="text-muted-foreground">Status</dt><dd className="mt-1">{offline ? 'Reconnecting…' : detail ? labels[detail.session.state] : 'Loading…'}</dd></div>
      </dl>
      {detail?.toolName && <p className="text-xs text-muted-foreground">{detail.toolName}</p>}
      {detail?.statusNote && <p className="text-xs text-muted-foreground">{detail.statusNote}</p>}
      <div className="-mx-4 -mb-2 flex flex-col gap-0.5 border-t px-2 pt-2">
        {capabilities?.fork && <Button variant="ghost" size="sm"
          className="h-8 w-full justify-start gap-2.5 px-2 font-normal"
          disabled={!detail || offline || !!detail.turnId || !!handoff.busy}
          title={detail?.turnId ? 'Fork after this turn finishes' : 'Copy this native conversation into a new session'}
          onClick={onFork}>
          {handoff.busy === 'fork' ? <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" /> : <GitFork className="size-4 text-muted-foreground" />}
          <span>Fork</span>
        </Button>}
        <Button variant="ghost" size="sm"
          className="h-8 w-full justify-start gap-2.5 px-2 font-normal"
          disabled={!detail || offline || !!handoff.busy}
          title="Start a new task with an editable excerpt of this conversation"
          onClick={onContinue}>
          {handoff.busy === 'continue' ? <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" /> : <FileInput className="size-4 text-muted-foreground" />}
          <span>Continue in new task</span>
        </Button>
        {onStartTeam && !inTeam && !offline && detail.session.canInput && canLead !== undefined && <>
          <Button variant="ghost" size="sm"
            className="h-8 w-full justify-start gap-2.5 px-2 font-normal"
            disabled={!canLead || !!handoff.busy} aria-describedby={canLead ? undefined : 'start-team-blocked'}
            title="This conversation leads a new team and keeps what it knows"
            onClick={onStartTeam}>
            <Users className="size-4 text-muted-foreground" />
            <span>Start a team</span>
          </Button>
          {!canLead && <p id="start-team-blocked" className="-mt-1 pr-2 pb-1 pl-[2.125rem] text-xs leading-[1.125rem] break-words text-muted-foreground">{updateFirst()}</p>}
        </>}
        {handoff.error && <p role="alert" className="break-words px-2 py-1 text-xs text-destructive">{handoff.error}</p>}
        {capabilities?.todos && <Button variant="ghost" size="sm"
          className="h-8 w-full justify-start gap-2.5 px-2 font-normal"
          onClick={onOpenTodos}>
          <ListTodo className="size-4 text-muted-foreground" />
          <span>Todo list</span>
        </Button>}
        {canRename && <Button variant="ghost" size="sm"
          className="h-8 w-full justify-start gap-2.5 px-2 font-normal"
          aria-label="Rename session" disabled={!detail || offline || savingName}
          onClick={onOpenRename}>
          <Pencil className="size-4 text-muted-foreground" />
          <span>Rename</span>
        </Button>}
      </div>
    </Popover.Content></Popover.Portal>
  </Popover.Root>, target);
}, (prev, next) =>
  prev.target === next.target &&
  prev.open === next.open &&
  prev.offline === next.offline &&
  prev.serverName === next.serverName &&
  prev.sessionKeyValue === next.sessionKeyValue &&
  prev.canRename === next.canRename &&
  prev.savingName === next.savingName &&
  prev.handoff.busy === next.handoff.busy &&
  prev.handoff.error === next.handoff.error &&
  prev.onOpenChange === next.onOpenChange &&
  prev.onFork === next.onFork &&
  prev.onContinue === next.onContinue &&
  prev.onStartTeam === next.onStartTeam &&
  prev.detail?.session.canInput === next.detail?.session.canInput &&
  prev.onOpenTodos === next.onOpenTodos &&
  prev.onOpenRename === next.onOpenRename &&
  Boolean(prev.detail) === Boolean(next.detail) &&
  prev.detail?.session.name === next.detail?.session.name &&
  prev.detail?.session.cwd === next.detail?.session.cwd &&
  prev.detail?.session.state === next.detail?.session.state &&
  prev.detail?.turnId === next.detail?.turnId &&
  prev.detail?.toolName === next.detail?.toolName &&
  prev.detail?.statusNote === next.detail?.statusNote &&
  prev.detail?.capabilities?.fork === next.detail?.capabilities?.fork &&
  prev.detail?.capabilities?.todos === next.detail?.capabilities?.todos);
