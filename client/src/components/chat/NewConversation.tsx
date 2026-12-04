import { useEffect, useState } from 'react';
import { ArrowUp, CalendarClock, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AiTools } from '@/components/server/AiTools';
import { SelectMenu } from '@/components/ui/select-menu';
import { useScheduleSupport } from '@/hooks/use-schedule-support';
import { connectionLabel, type ServerGroup } from '@/lib/server-groups';
import { useServerStore } from '@/stores/server-store';
import type { ConversationDraft } from '@/stores/session-view-store';
import { absoluteDirectory, readFolders } from '@/lib/folders';
import { api } from '@/lib/api';
import type { ToolInventory, ToolStatus } from '../../../../server/src/types';
import { FolderPicker } from './FolderPicker';
import { MessageInput } from './MessageInput';

function setupAction(status?: ToolStatus) {
  if (status?.state === 'missing') return 'Install';
  if (status?.state === 'signin' || status?.signedIn === false) return 'Sign in';
  if (status?.state === 'installed') return 'Connect';
  return 'Set up';
}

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

  const [setup, setSetup] = useState<{ accountId: string; toolId?: string }>();
  const settings = useServerStore(state => state.servers);
  const accounts = group.accounts.filter(account => account.installableTools?.length && account.state === 'connected');
  const [inventories, setInventories] = useState<Record<string, ToolStatus[]>>({});
  // The monitor catalog describes supported tools. Only a CLI probe can confirm a missing install.
  const accountIds = accounts.filter(account => account.installableTools?.some(tool =>
    !settings.some(server => server.sshAccountId === account.id && server.tool === tool.id)))
    .map(account => account.id).join(',');
  useEffect(() => {
    if (!accountIds || setup) return;
    const controller = new AbortController();
    const { signal } = controller;
    for (const id of accountIds.split(',')) {
      void api<ToolInventory>(`/servers/${encodeURIComponent(id)}/ai-tools?setup=1`, { signal })
        .then(result => result.tools).catch(() => [])
        .then(tools => {
          if (!signal.aborted) setInventories(previous => ({ ...previous, [id]: tools }));
        });
    }
    return () => controller.abort();
  }, [accountIds, setup]);
  const setupOptions = accounts.flatMap(account => {
    const suffix = group.accounts.length > 1 ? ' · ' + account.username : '';
    const missing = (account.installableTools ?? []).flatMap(tool => {
      const saved = settings.find(server => server.sshAccountId === account.id && server.tool === tool.id);
      const current = group.connections.find(server => server.id === saved?.id);
      if (current && current.state !== 'error') return [];
      const status = inventories[account.id]?.find(item => item.id === tool.id);
      const action = current ? (/sign in|authenticate/i.test(current.error ?? '') ? 'Sign in' : 'Manage') : setupAction(status);
      return [{ value: 'setup:' + account.id + ':' + tool.id, label: tool.name + suffix + ' · ' + action,
        accountId: account.id, toolId: tool.id, connectionId: current?.id }];
    });
    return [...missing, { value: 'manage:' + account.id, label: 'AI tools…' + suffix, accountId: account.id,
      toolId: undefined, connectionId: undefined }];
  });
  const tools = group.connections.filter(tool => !setupOptions.some(option => option.connectionId === tool.id))
    .map(tool => ({ value: tool.id, label: connectionLabel(tool, group.connections), disabled: tool.state !== 'connected' }));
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
          <SelectMenu aria-label="Tool" value={serverId} placeholder="Choose tool" disabled={busy} side="top"
            className="h-8 w-auto max-w-[55%] shrink-0 px-2.5"
            onValueChange={value => {
              const option = setupOptions.find(item => item.value === value);
              if (option) setSetup(option);
              else onChange({ serverId: value, error: undefined });
            }}
            options={[...tools, ...setupOptions]} />
          {setup && <AiTools accountId={setup.accountId} toolId={setup.toolId} onClose={() => setSetup(undefined)}
            onSelect={id => {
              onChange({ serverId: id, directory: directory || undefined, error: undefined });
              setSetup(undefined);
            }} />}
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
