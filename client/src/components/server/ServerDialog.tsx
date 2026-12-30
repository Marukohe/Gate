import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { ConfirmDialog, Frame } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/select-menu';
import type { Server } from '@/stores/server-store';
import { api } from '@/lib/api';
import type { LocalHostInfo, MonitorServer, SshHost, ToolDefinition } from '@shared/types';
import { AiTools } from './AiTools';
import { ToolConnectionSelect } from './ToolConnectionSelect';

const authenticationOptions = [{ value: 'privateKey', label: 'SSH key' }, { value: 'password', label: 'Password' }];

export function ServerDialog({ open, onOpenChange, editServer, onSaved, connections = [], accounts = [], accountTools = [], onSelectConnection }: {
  open: boolean; onOpenChange: (value: boolean) => void; editServer: Server | null; onSaved: () => void;
  connections?: MonitorServer[]; accounts?: MonitorServer[]; accountTools?: Server[]; onSelectConnection?: (id: string) => void;
}) {
  const [auth, setAuth] = useState('privateKey');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<ToolDefinition[]>([]);
  const [hosts, setHosts] = useState<string[]>([]);
  const [local, setLocal] = useState<LocalHostInfo | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [hostError, setHostError] = useState('');
  const [mode, setMode] = useState<'choose' | 'local' | 'config' | 'manual'>('choose');
  const [alias, setAlias] = useState('');
  const [profile, setProfile] = useState<SshHost | null>(null);
  const [resolving, setResolving] = useState(false);
  const resolveController = useRef<AbortController | null>(null);
  const autoName = useRef('');
  const [fields, setFields] = useState({ name: '', host: '', port: '22', username: '', privateKeyPath: '' });
  const account = editServer?.tool === 'ssh';
  const isLocal = editServer ? editServer.authType === 'local' : mode === 'local';
  const [showTools, setShowTools] = useState(false);
  const [toolPathsOpen, setToolPathsOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const canInstall = accounts.find(item => item.id === editServer?.id)?.installableTools?.length;
  const accountChoices = [...accounts, ...connections];
  const identityFiles = [...new Set(profile?.identityFiles ?? [])];
  const currentOverride = (tool: ToolDefinition) => {
    const path = accountTools.find((server) => server.tool === tool.id)?.executablePath;
    return path && path !== tool.executable ? path : '';
  };
  const field = (name: keyof typeof fields, value: string) => setFields((current) => ({ ...current, [name]: value }));
  useEffect(() => {
    if (!open) return;
    setAuth(editServer?.authType ?? 'privateKey'); setError('');
    setFields({ name: editServer?.name || '', host: editServer?.host || '', port: String(editServer?.port ?? 22),
      username: editServer?.username || '', privateKeyPath: editServer?.privateKeyPath || '' });
    setMode(editServer ? (editServer.authType === 'local' ? 'local' : 'manual') : 'choose');
    setAlias(''); setProfile(null); setResolving(false); autoName.current = '';
    setHosts([]); setLocal(null); setHostError(''); setLoadingHosts(!editServer);
    setToolPathsOpen(false); setConfirmRemove(false);
    const controller = new AbortController();
    if (editServer?.tool === 'ssh') void api<{ tools: ToolDefinition[] }>('/tools', { signal: controller.signal }).then((data) => setTools(data.tools))
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    if (!editServer) void api<{ hosts: string[]; local?: LocalHostInfo | null }>('/ssh/hosts', { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        const localHost = data.local ?? null;
        setHosts(data.hosts);
        setLocal(localHost);
        if (!data.hosts.length) {
          if (localHost && !localHost.added) {
            setMode('local');
            setAuth('local');
            autoName.current = localHost.hostname;
            setFields((current) => ({ ...current, name: current.name || localHost.hostname }));
          } else {
            setMode('manual');
          }
        }
      })
      .catch(() => { if (!controller.signal.aborted) { setHostError('Could not read SSH hosts. You can enter the connection manually.'); setMode('manual'); } })
      .finally(() => { if (!controller.signal.aborted) setLoadingHosts(false); });
    return () => { controller.abort(); resolveController.current?.abort(); };
  }, [open, editServer]);
  async function chooseHost(value: string) {
    resolveController.current?.abort(); setHostError(''); setResolving(false); setProfile(null);
    if (value === '@local') {
      setMode('local'); setAlias(''); setAuth('local');
      if (local) {
        const previous = autoName.current;
        autoName.current = local.hostname;
        setFields((current) => ({ ...current, name: !current.name || current.name === previous ? local.hostname : current.name }));
      }
      return;
    }
    if (value === '@manual') {
      setMode('manual'); setAlias('');
      setAuth((current) => current === 'local' ? 'privateKey' : current);
      return;
    }
    const controller = new AbortController(); resolveController.current = controller;
    setMode('config'); setAlias(value); setResolving(true);
    try {
      const host = await api<SshHost>(`/ssh/hosts/${encodeURIComponent(value)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const previous = autoName.current;
      autoName.current = value;
      setProfile(host); setAuth(host.identityFiles.length ? 'privateKey' : 'password');
      setFields((current) => ({ name: !current.name || current.name === previous ? value : current.name,
        host: host.host, port: String(host.port), username: host.username, privateKeyPath: host.identityFiles[0] || '' }));
    } catch (error) { if (!controller.signal.aborted) setHostError((error as Error).message); }
    finally { if (!controller.signal.aborted) setResolving(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    const body = Object.fromEntries(new FormData(event.currentTarget));
    if (editServer && body.password === '') delete body.password;
    const executables: Record<string, FormDataEntryValue> = {};
    for (const tool of tools) {
      const key = `executable-${tool.id}`;
      if (body[key] !== undefined && body[key] !== currentOverride(tool)) executables[tool.id] = body[key];
      delete body[key];
    }
    const url = !editServer ? '/ssh/accounts' : account ? `/ssh/accounts/${editServer.id}` : `/servers/${editServer.id}`;
    try {
      await api(url, { method: editServer ? 'PUT' : 'POST', body: JSON.stringify({ ...body, authType: isLocal ? 'local' : auth, executables }) });
      onSaved(); onOpenChange(false);
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      if (account && (Object.keys(executables).length > 0 || /absolute path|tool executable|path for /i.test(message))) {
        setToolPathsOpen(true);
      }
    } finally { setBusy(false); }
  }
  async function remove() {
    if (!editServer) return;
    setBusy(true);
    try {
      await api(`/servers/${editServer.id}`, { method: 'DELETE' });
      onSaved();
      onOpenChange(false);
    } finally { setBusy(false); }
  }
  const connectionFields = <>
    <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
      <label className="form-field">Host<Input name="host" required value={fields.host} onChange={(e) => field('host', e.target.value)} placeholder="192.168.1.10" /></label>
      <label className="form-field">Port<Input name="port" type="number" min="1" max="65535" required value={fields.port} onChange={(e) => field('port', e.target.value)} /></label>
    </div>
    <div className="field-pair">
      <label className="form-field">Username<Input name="username" required value={fields.username} onChange={(e) => field('username', e.target.value)} /></label>
      <label className="form-field">Sign in with
        <SelectMenu aria-label="Authentication" value={auth} onValueChange={setAuth} options={authenticationOptions} />
      </label>
    </div>
    {auth === 'privateKey' ? <div className="form-field">
      <label htmlFor="ssh-key-path">Key path on Gate's machine</label>
      <div className="flex min-w-0 gap-2">
        <Input id="ssh-key-path" name="privateKeyPath" required className="min-w-0 flex-1"
          value={fields.privateKeyPath} onChange={(e) => field('privateKeyPath', e.target.value)} placeholder="~/.ssh/id_ed25519" />
        {(identityFiles.length > 1 || identityFiles.length === 1 && identityFiles[0] !== fields.privateKeyPath) &&
          <SelectMenu aria-label="Configured SSH keys" value="" placeholder="SSH keys" className="w-auto shrink-0"
            disabled={busy} onValueChange={(value) => field('privateKeyPath', value)}
            options={identityFiles.map((file) => ({ value: file, label: file, title: file }))} />}
      </div>
    </div>
      : <label className="form-field">Password<Input key={alias} name="password" type="password" autoComplete="new-password"
        required={!editServer?.hasPassword} placeholder={editServer?.hasPassword ? 'Leave empty to keep saved password' : ''} /></label>}
  </>;
  const canAddLocal = !!local && !local.added;
  const hostOptions = [
    ...(canAddLocal ? [{ value: '@local', label: 'This machine (no SSH)', description: `${local.username} · Local background service` }] : []),
    ...hosts.map((host) => ({ value: host, label: host })),
    { value: '@manual', label: 'Enter manually…' },
  ];
  const removeLabel = !account && connections.length > 1 ? 'Remove tool' : 'Remove server';
  if (!open) return null;
  return <Frame title={editServer ? 'Edit server' : 'Add server'} busy={busy} error={error} size="sm" onClose={() => onOpenChange(false)}
    about={editServer ? (isLocal ? 'Local machine account settings.' : 'SSH connection settings.') : 'Connect this machine, or another one over SSH.'}
    footer={<>
      {editServer && <Button type="button" size="sm" variant="ghost" className="foot-start danger" disabled={busy} onClick={() => setConfirmRemove(true)}>{removeLabel}</Button>}
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
      <Button size="sm" form="server-form" disabled={busy || resolving || mode === 'choose' || mode === 'config' && !profile}>{busy ? (isLocal ? 'Setting up…' : editServer && !account ? 'Saving…' : 'Checking SSH…') : editServer ? 'Save' : 'Add server'}</Button>
    </>}>
    {showTools && editServer && <AiTools accountId={editServer.id} onClose={() => setShowTools(false)} />}
    <form id="server-form" key={editServer?.id ?? 'new'} onSubmit={save}
      onInvalidCapture={(event) => {
        const target = event.target as HTMLElement;
        const details = target.closest('details');
        if (!details || details.open) return;
        if (details.dataset.fold === 'tool-paths') setToolPathsOpen(true);
        else details.open = true;
      }}>
      {!editServer && <div className="form-field">
        <label htmlFor="ssh-host">Machine</label>
        <SelectMenu id="ssh-host" value={mode === 'manual' ? '@manual' : mode === 'local' ? '@local' : alias} disabled={busy}
          placeholder={loadingHosts ? 'Reading SSH config…' : canAddLocal ? 'Choose this machine or an SSH host…' : 'Choose an existing host…'}
          onValueChange={(value) => void chooseHost(value)}
          options={hostOptions} />
        {mode === 'choose' && !hostError && <p className="field-help">Hosts come from ~/.ssh/config on the machine running Gate.</p>}
        {resolving && <p role="status" className="field-help">Reading connection settings…</p>}
        {hostError && <p role="alert" className="frame-error text-xs">{hostError}</p>}
      </div>}
      {editServer && onSelectConnection && (accounts.length && accountChoices.length > 1
        ? <label className="form-field">SSH account
          <SelectMenu aria-label="SSH account" value={editServer.id} disabled={busy} onValueChange={onSelectConnection}
            options={accountChoices.map((choice) => ({ value: choice.id, label: `${choice.username} · ${choice.toolName ?? choice.name}` }))} />
        </label>
        : !accounts.length && connections.length > 1
          ? <ToolConnectionSelect connections={connections} value={editServer.id} onChange={onSelectConnection} disabled={busy} />
          : null)}
      <label className="form-field">Name<Input name="name" required value={fields.name} onChange={(e) => field('name', e.target.value)} placeholder="Development" /></label>
      {isLocal ? <p className="field-help">This machine · {editServer ? editServer.username : local?.username}. Tools run in a Gate service in the background, without SSH.</p>
        : mode === 'manual' ? connectionFields : mode === 'config' && profile ? <details key={alias} open={!profile.identityFiles.length} className="gate-fold">
        <summary>Connection<small className="truncate">{fields.username}@{fields.host}:{fields.port}</small><ChevronRight /></summary>
        <div className="grid gap-3.5 pt-1 pb-3">{connectionFields}</div>
      </details> : null}
      {editServer && !account && <label className="form-field">Tool executable
          <Input name="executablePath" required defaultValue={editServer.executablePath || editServer.codexPath || editServer.tool || 'codex'} />
        </label>}
      {account && <div className="border-b">
        {!!canInstall && <button type="button" className="gate-link-row" onClick={() => setShowTools(true)} disabled={busy}>AI tools<ChevronRight /></button>}
        <details data-fold="tool-paths" open={toolPathsOpen} onToggle={(event) => setToolPathsOpen(event.currentTarget.open)} className="gate-fold">
          <summary>Tool paths<ChevronRight /></summary>
          <div className="grid gap-3 pb-3">
            <p className="field-help">Only needed when a tool is missing from {isLocal ? 'your login PATH' : 'the SSH login PATH'}.</p>
            {tools.map((tool) => <label key={tool.id} className="form-field">{tool.name}
              <Input key={currentOverride(tool)} name={`executable-${tool.id}`} defaultValue={currentOverride(tool)} placeholder={tool.executable} />
            </label>)}
          </div>
        </details></div>}
    </form>
    <ConfirmDialog open={confirmRemove && !!editServer} title={editServer ? `Remove ${editServer.name}?` : 'Remove server?'}
      body={editServer ? `This removes ${editServer.name} from Gate. Sessions on the machine stay.` : ''}
      confirmLabel={removeLabel} pendingLabel="Removing…"
      onClose={() => setConfirmRemove(false)}
      onConfirm={remove} />
  </Frame>;
}
