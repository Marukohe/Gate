import { createPortal } from 'react-dom';
import { Popover } from 'radix-ui';
import { ChevronDown, FileInput, GitFork, ListTodo, LoaderCircle, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SessionPinButton } from '@/components/monitor/SessionPinButton';
import { labels } from '@/lib/session';
import type { SessionDetail } from '@shared/types';

export function SessionHeader({
  target, open, onOpenChange, detail, offline, serverName, sessionKeyValue,
  canRename, savingName, handoff, onFork, onContinue, onOpenTodos, onOpenRename,
}: {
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
  onOpenTodos: () => void;
  onOpenRename: () => void;
}) {
  if (!target) return null;
  const capabilities = detail?.capabilities;
  return createPortal(<Popover.Root open={open} onOpenChange={onOpenChange}>
    <div className="relative flex min-w-0 items-center gap-1.5 rounded-md px-1 py-1.5">
      <span aria-hidden="true" className={`monitor-dot monitor-${offline ? 'unknown' : detail?.session.state ?? 'unknown'}`} />
      <h1 className="min-w-0 truncate text-sm font-semibold">{detail?.session.name ?? 'Session'}</h1>
      <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      <Popover.Trigger asChild><button type="button" aria-label="Session details" title={`${serverName} · ${detail?.session.cwd ?? ''}`}
        className="absolute inset-0 rounded-md hover:bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring" /></Popover.Trigger>
    </div>
    <Popover.Portal><Popover.Content align="start" sideOffset={10} collisionPadding={16} aria-label="Session details"
      className="z-50 w-[min(24rem,calc(100vw-2rem))] space-y-3 rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 break-words text-sm font-semibold">{detail?.session.name ?? 'Session'}</p>
        <SessionPinButton sessionKey={sessionKeyValue} disabled={!detail} />
      </div>
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted-foreground">Server</dt><dd className="mt-1 break-words">{serverName}</dd></div>
        <div><dt className="text-muted-foreground">Working directory</dt><dd className="mt-1 break-all">{detail?.session.cwd || 'Loading…'}</dd></div>
        <div><dt className="text-muted-foreground">Status</dt><dd className="mt-1">{offline ? 'Reconnecting…' : detail ? labels[detail.session.state] : 'Loading…'}</dd></div>
      </dl>
      {detail?.toolName && <p className="text-xs text-muted-foreground">{detail.toolName}</p>}
      {detail?.statusNote && <p className="text-xs text-muted-foreground">{detail.statusNote}</p>}
      <div className="flex flex-wrap gap-2 border-t pt-3">
        {capabilities?.fork && <Button variant="ghost" size="sm" disabled={!detail || offline || !!detail.turnId || !!handoff.busy}
          title={detail?.turnId ? 'Fork after this turn finishes' : 'Copy this native conversation into a new session'}
          onClick={onFork}>
          {handoff.busy === 'fork' ? <LoaderCircle className="motion-safe:animate-spin" /> : <GitFork />}Fork</Button>}
        <Button variant="ghost" size="sm" disabled={!detail || offline || !!handoff.busy}
          title="Start a new task with an editable excerpt of this conversation"
          onClick={onContinue}>
          {handoff.busy === 'continue' ? <LoaderCircle className="motion-safe:animate-spin" /> : <FileInput />}Continue in new task</Button>
      </div>
      {handoff.error && <p role="alert" className="break-words text-xs text-destructive">{handoff.error}</p>}
      {(capabilities?.todos || canRename) && <div className="flex flex-wrap gap-2 border-t pt-3">
        {capabilities?.todos && <Button variant="ghost" size="sm" onClick={onOpenTodos}><ListTodo />Todo list</Button>}
        {canRename && <Button variant="ghost" size="sm" aria-label="Rename session" disabled={!detail || offline || savingName}
          onClick={onOpenRename}><Pencil />Rename</Button>}
      </div>}
    </Popover.Content></Popover.Portal>
  </Popover.Root>, target);
}
