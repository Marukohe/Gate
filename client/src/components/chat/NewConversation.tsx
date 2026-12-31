import { useEffect, useState } from 'react';
import { ArrowUp, CalendarClock, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { GateMark } from '@/components/GateMark';
import { AiTools } from '@/components/server/AiTools';
import { SelectMenu } from '@/components/ui/select-menu';
import { useScheduleSupport } from '@/hooks/use-schedule-support';
import { connectionLabel, serverLabel, toolName, type ServerGroup } from '@/lib/server-groups';
import { useServerStore } from '@/stores/server-store';
import type { ConversationDraft } from '@/stores/session-view-store';
import { absoluteDirectory, readFolders } from '@/lib/folders';
import { api } from '@/lib/api';
import { useToolLogin } from '@/hooks/use-tool-login';
import { mustSignIn, readLogins, signedOut } from '@/lib/sign-in';
import type { ToolInventory, ToolStatus } from '@shared/types';
import { FolderPicker } from './FolderPicker';
import { BranchPicker } from '@/components/git/BranchPicker';
import { MessageInput } from './MessageInput';
import { MessageBubble } from './MessageBubble';
import { SignInNotice } from './SignInNotice';
import { SignInContext } from './sign-in-context';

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
  const [initialTool] = useState(() => group.connections.find((tool) => tool.state === 'connected')?.id ?? group.connections.find(signedOut)?.id ?? group.connections[0]?.id);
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

  const [setup, setSetup] = useState<{ accountId: string; toolId?: string; owners?: Map<string, string> }>();
  const settings = useServerStore(state => state.servers);
  // Legacy SSH profiles for one user can each own a different subset of tools.
  const profiles = group.accounts.filter(account => account.installableTools?.length && account.state === 'connected');
  const accounts = profiles.filter((account, index) => profiles.findIndex(other => other.username === account.username) === index)
    .map(account => {
      const connections = group.connections.filter(server => server.username === account.username);
      const catalog = (account.installableTools ?? []).map(tool => {
        const current = connections.find(server => server.tool === tool.id && server.state === 'connected')
          ?? connections.find(server => server.tool === tool.id);
        const owner = current && settings.find(server => server.id === current.id)?.sshAccountId;
        return { tool, current, accountId: owner ?? account.id };
      });
      return { account, catalog };
    });
  const [inventories, setInventories] = useState<Record<string, ToolStatus[]>>({});
  const accountIds = accounts.filter(({ catalog }) => catalog.some(item => !item.current))
    .map(({ account }) => account.id).join(',');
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
  // Read once when the draft opens and again after a sign-in, never while polling. Until then, or without an answer, sending stays possible.
  const [logins, setLogins] = useState<Record<string, ToolStatus[]>>({});
  const owners = new Map(accounts.flatMap(({ catalog }) => catalog.flatMap(({ tool, current, accountId }) =>
    current ? [[current.id, { accountId, toolId: tool.id }] as const] : [])));
  const loginIds = [...new Set([...owners.values()].map((owner) => owner.accountId))].sort().join(',');
  useEffect(() => {
    if (!loginIds || setup) return;
    const controller = new AbortController();
    const { signal } = controller;
    for (const id of loginIds.split(',')) {
      void readLogins(id, signal).then((tools) => { if (!signal.aborted) setLogins((previous) => ({ ...previous, [id]: tools })); })
        .catch(() => { if (!signal.aborted) setLogins((previous) => ({ ...previous, [id]: [] })); });
    }
    return () => controller.abort();
  }, [loginIds, setup]);
  const loginOf = (id: string) => {
    const owner = owners.get(id);
    return owner && logins[owner.accountId]?.find((tool) => tool.id === owner.toolId);
  };
  const needsLogin = (tool?: ServerGroup['connections'][number]) => !!tool && (signedOut(tool) || mustSignIn(loginOf(tool.id)));
  const blocked = connection?.state === 'connected' ? mustSignIn(loginOf(serverId)) : false;
  const refused = draft.signedOut?.serverId === serverId ? draft.signedOut : undefined;
  const signIn = useToolLogin(serverId, (status) => {
    const owner = owners.get(serverId);
    if (owner) setLogins((previous) => ({ ...previous, [owner.accountId]: [
      ...(previous[owner.accountId] ?? []).filter((tool) => tool.id !== owner.toolId), ...(status ? [status] : [])] }));
    if (refused && status?.signedIn) onChange({ signedOut: { ...refused, signedIn: true } });
  });
  // Prefer a tool that is ready, but only while nothing was typed or chosen here.
  const ready = connection && needsLogin(connection) && !draft.toolChosen && !draft.text && !busy && !signIn.dialog && !signIn.checking
    ? group.connections.find((tool) => tool.state === 'connected' && !needsLogin(tool) && loginOf(tool.id)?.signedIn === true)?.id : undefined;
  useEffect(() => { if (ready) onChange({ serverId: ready }); }, [ready, onChange]);
  const setupOptions = accounts.flatMap(({ account, catalog }) => {
    const suffix = accounts.length > 1 ? ' · ' + account.username : '';
    const missing = catalog.flatMap(({ tool, current, accountId }) => {
      if (current && (current.state !== 'error' || signedOut(current))) return [];
      const status = inventories[accountId]?.find(item => item.id === tool.id);
      const action = current ? (/sign in|authenticate/i.test(current.error ?? '') ? 'Sign in' : 'Manage') : setupAction(status);
      return [{ value: 'setup:' + accountId + ':' + tool.id, label: tool.name + suffix, hint: action,
        accountId, toolId: tool.id, connectionId: current?.id }];
    });
    const owners = new Map(catalog.map(({ tool, accountId }) => [tool.id, accountId]));
    return [...missing, { value: 'manage:' + account.id, label: 'AI tools…' + suffix, accountId: account.id,
      owners, toolId: undefined, connectionId: undefined }];
  });
  const tools = group.connections.filter(tool => !setupOptions.some(option => option.connectionId === tool.id))
    .map(tool => ({ value: tool.id, label: connectionLabel(tool, group.connections), hint: needsLogin(tool) ? 'Sign in' : undefined,
      disabled: tool.state !== 'connected' && !signedOut(tool) }));
  const canSend = connected && absoluteDirectory(directory) && !!draft.text.trim() && !busy && !blocked;
  return <main className="flex h-full min-h-0 flex-col" aria-label="New conversation">
    {draft.sending ? <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-4 sm:px-6"><MessageBubble item={draft.sending.item} /></div>
    </div> : <div className="page-none min-h-0 flex-1">
      <GateMark variant="full" />
      <h1>New conversation</h1>
      <p>{serverLabel(group)}</p>
    </div>}
    <div className="bg-background px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
      <div className="mx-auto max-w-3xl space-y-2">
        {draft.error && <p role="alert" className="frame-error">{draft.error}</p>}
        {!connected && !signedOut(connection) && <p role="status" className="field-help">Choose a connected tool.</p>}
        {connection && refused && <SignInContext value={{ toolName: toolName(connection), serverName: serverLabel(group), signedIn: !!refused.signedIn,
          checking: signIn.checking, open: signIn.open }}><SignInNotice text={refused.error} /></SignInContext>}
        <form className="chat-compose" onSubmit={(event) => {
          // React also passes on submits from the folder and branch popovers, which are drawn elsewhere but belong to this form.
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (canSend) onSend(serverId, directory, draft.text);
        }}>
          <MessageInput autoFocus className="chat-text" value={draft.text} disabled={busy}
            onChange={(event) => onChange({ serverId, text: event.target.value, error: undefined })} />
          <div className="compose-bar">
            <div className="compose-new">
              <SelectMenu aria-label="Tool" value={serverId} placeholder="Choose tool" disabled={busy} side="top"
                onValueChange={value => {
                  const option = setupOptions.find(item => item.value === value);
                  if (option) setSetup(option);
                  else onChange({ serverId: value, toolChosen: true, error: undefined });
                }}
                options={[...tools, ...setupOptions]} />
              <FolderPicker key={serverId} serverId={serverId} path={directory} recent={recent.filter((path) => path !== directory).slice(0, 12)}
                disabled={!connected || busy} onSelect={(directory) => onChange({ directory, error: undefined })} />
              {connected && absoluteDirectory(directory) && <BranchPicker key={JSON.stringify([serverId, directory])}
                serverId={serverId} cwd={directory} busy={busy} onChange={onChange} />}
            </div>
            <span className="compose-end">
              {supportsSchedules && <Button type="button" variant="ghost" size="icon-sm" className="compose-schedule" aria-label="Schedule prompt" title="Schedule prompt"
                disabled={!canSend || draft.text.trimStart().startsWith('!')} onClick={() => onSchedule(serverId, directory, draft.text)}><CalendarClock /></Button>}
              <Button type="submit" size="icon-sm" aria-label="Send message" aria-busy={busy} disabled={!canSend}>
                {busy ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}
              </Button>
            </span>
          </div>
        </form>
        {connection && !refused && needsLogin(connection) && <div role="status" className="sign-line">
          <i aria-hidden="true" /><span>{toolName(connection)} is not signed in on {serverLabel(group)}.</span>
          {signIn.open && <Button type="button" size="sm" variant="outline" disabled={signIn.checking} onClick={signIn.open}>{signIn.checking ? 'Checking…' : 'Sign in'}</Button>}
        </div>}
        {signIn.dialog}
        {setup && <AiTools accountId={setup.accountId} toolId={setup.toolId} owners={setup.owners} onClose={() => setSetup(undefined)}
          onSelect={id => {
            onChange({ serverId: id, toolChosen: true, directory: directory || undefined, error: undefined });
            setSetup(undefined);
          }} />}
      </div>
    </div>
  </main>;
}
