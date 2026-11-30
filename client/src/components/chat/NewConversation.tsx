import { useEffect, useState } from 'react';
import { ArrowUp, CalendarClock, ChevronDown, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useScheduleSupport } from '@/hooks/use-schedule-support';
import { connectionLabel, type ServerGroup } from '@/lib/server-groups';
import { useServerStore } from '@/stores/server-store';
import type { ConversationDraft } from '@/stores/session-view-store';
import { absoluteDirectory, readFolders } from '@/lib/folders';
import { FolderPicker } from './FolderPicker';
import { MessageInput } from './MessageInput';

export function NewConversation({ group, draft, onChange, onSend, onSchedule }: {
  group: ServerGroup; draft: ConversationDraft;
  onChange: (patch: Partial<ConversationDraft>) => void;
  onSend: (serverId: string, directory: string, text: string) => void;
  onSchedule: (serverId: string, directory: string, text: string) => void;
}) {
  const busy = !!draft.busy;
  const [initialTool] = useState(() => group.connections.find((tool) => tool.state === 'connected')?.id ?? group.connections[0]?.id);
  const serverId = draft.serverId ?? initialTool ?? '';
  const connection = group.connections.find((tool) => tool.id === serverId);
  const connected = connection?.state === 'connected';
  const supportsSchedules = useScheduleSupport(`/servers/${encodeURIComponent(serverId)}`, connected);
  const serverDefault = useServerStore((state) => state.servers.find((server) => server.id === serverId)?.defaultWorkingDir);
  const recent = [...new Set(connection?.sessions.flatMap((session) => [session.cwd, session.projectPath ?? '']).filter(absoluteDirectory) ?? [])];
  const currentFolder = draft.previousFolder?.serverId === serverId ? draft.previousFolder.path : undefined;
  const known = [draft.directory, currentFolder, serverDefault, recent[0]].find((path) => path && absoluteDirectory(path));
  const [home, setHome] = useState<{ serverId: string; path: string } | null>(null);
  const directory = known ?? (home?.serverId === serverId ? home.path : '');
  useEffect(() => {
    if (known || !connected || home?.serverId === serverId) return;
    const controller = new AbortController();
    void readFolders(serverId, '.', controller.signal)
      .then(({ path }) => { if (!controller.signal.aborted) setHome({ serverId, path }); })
      .catch(() => {}); // The folder picker still accepts a manually entered path.
    return () => controller.abort();
  }, [serverId, connected, known, home]);

  const canSend = connected && absoluteDirectory(directory) && !!draft.text.trim() && !busy;
  return <main className="flex h-full min-h-0 flex-col" aria-label="New conversation">
    <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center">
      <h1 className="text-xl font-semibold tracking-tight">New conversation</h1>
    </div>
    <div className="border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
      <div className="mx-auto max-w-3xl space-y-3">
        <div className="flex min-w-0 items-center gap-2">
          <FolderPicker key={serverId} serverId={serverId} path={directory} recent={recent.filter((path) => path !== directory).slice(0, 12)}
            disabled={!connected || busy} onSelect={(directory) => onChange({ directory, error: undefined })} />
          <span className="relative min-w-0 max-w-[55%] shrink-0">
            <select aria-label="Tool" value={serverId} disabled={busy} onChange={(event) => onChange({ serverId: event.target.value, error: undefined })}
              className="h-8 w-full min-w-0 truncate appearance-none rounded-md border bg-background pl-2.5 pr-7 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60">
              {!connection && <option value={serverId} disabled>Choose tool</option>}
              {group.connections.map((tool) => <option key={tool.id} value={tool.id} disabled={tool.state !== 'connected'}>
                {connectionLabel(tool, group.connections)}
              </option>)}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          </span>
        </div>
        {draft.error && <p role="alert" className="break-words text-sm text-destructive">{draft.error}</p>}
        {!connected && <p role="status" className="text-xs text-muted-foreground">Choose a connected tool.</p>}
        <form className="flex items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (canSend) onSend(serverId, directory, draft.text);
        }}>
          <MessageInput autoFocus value={draft.text} disabled={busy}
            onChange={(event) => onChange({ serverId, text: event.target.value, error: undefined })} />
          {supportsSchedules && <Button type="button" variant="outline" size="icon-lg" aria-label="Schedule prompt" title="Schedule prompt"
            disabled={!canSend || draft.text.trimStart().startsWith('!')} onClick={() => onSchedule(serverId, directory, draft.text)}><CalendarClock /></Button>}
          <Button type="submit" size="icon-lg" aria-label="Send message" aria-busy={busy} disabled={!canSend}>
            {busy ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}
          </Button>
        </form>
      </div>
    </div>
  </main>;
}
