import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/select-menu';
import type { Server } from '@/stores/server-store';
import { api } from '@/lib/api';
import type { MonitorServer, SshHost, ToolDefinition } from '../../../../server/src/types';
import { AiTools } from './AiTools';
import { ToolConnectionSelect } from './ToolConnectionSelect';

const authenticationOptions = [{ value: 'privateKey', label: 'SSH key' }, { value: 'password', label: 'Password' }];

export function ServerDialog({ open, onOpenChange, editServer, onSaved, connections = [], accounts = [], accountTools = [], onSelectConnection }: {
  open: boolean; onOpenChange: (value: boolean) => void; editServer: Server | null; onSaved: () => void;
  connections?: MonitorServer[]; accounts?: MonitorServer[]; accountTools?: Server[]; onSelectConnection?: (id: string) => void;
}) {
  const [desktopAccount, setDesktopAccount] = useState<string | null>(null);
  const [auth, setAuth] = useState('privateKey');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<ToolDefinition[]>([]);
  const [hosts, setHosts] = useState<string[]>([]);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [hostError, setHostError] = useState('');
  const [mode, setMode] = useState<'choose' | 'config' | 'manual'>('choose');
  const [alias, setAlias] = useState('');
  const [profile, setProfile] = useState<SshHost | null>(null);
  const [resolving, setResolving] = useState(false);
  const resolveController = useRef<AbortController | null>(null);
  const [fields, setFields] = useState({ name: '', host: '', port: '22', username: '', privateKeyPath: '' });
  const account = editServer?.tool === 'ssh';
  const [showTools, setShowTools] = useState(false);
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
    setDesktopAccount(null);
    setAuth(editServer?.authType ?? 'privateKey'); setError('');
    setFields({ name: editServer?.name || '', host: editServer?.host || '', port: String(editServer?.port ?? 22),
      username: editServer?.username || '', privateKeyPath: editServer?.privateKeyPath || '' });
    setMode(editServer ? 'manual' : 'choose'); setAlias(''); setProfile(null); setResolving(false);
    setHosts([]); setHostError(''); setLoadingHosts(!editServer);
    const controller = new AbortController();
    if (editServer?.tool === 'ssh') void api<{ tools: ToolDefinition[] }>('/tools', { signal: controller.signal }).then((data) => setTools(data.tools))
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    if (!editServer) void api<{ hosts: string[] }>('/ssh/hosts', { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) { setHosts(data.hosts); if (!data.hosts.length) setMode('manual'); } })
      .catch(() => { if (!controller.signal.aborted) { setHostError('Could not read SSH hosts. You can enter the connection manually.'); setMode('manual'); } })
      .finally(() => { if (!controller.signal.aborted) setLoadingHosts(false); });
    return () => { controller.abort(); resolveController.current?.abort(); };
  }, [open, editServer]);
  async function chooseHost(value: string) {
    resolveController.current?.abort(); setHostError(''); setResolving(false); setProfile(null);
    if (value === '@manual') { setMode('manual'); return; }
    const controller = new AbortController(); resolveController.current = controller;
    setMode('config'); setAlias(value); setResolving(true);
    try {
      const host = await api<SshHost>(`/ssh/hosts/${encodeURIComponent(value)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setProfile(host); setAuth(host.identityFiles.length ? 'privateKey' : 'password');
      setFields((current) => ({ name: !current.name || current.name === alias ? value : current.name,
        host: host.host, port: String(host.port), username: host.username, privateKeyPath: host.identityFiles[0] || '' }));
    } catch (error) { if (!controller.signal.aborted) setHostError((error as Error).message); }
    finally { if (!controller.signal.aborted) setResolving(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    const body = Object.fromEntries(new FormData(event.currentTarget));
    const executables: Record<string, FormDataEntryValue> = {};
    for (const tool of tools) {
      const key = `executable-${tool.id}`;
      if (body[key] !== undefined && body[key] !== currentOverride(tool)) executables[tool.id] = body[key];
      delete body[key];
    }
    const url = !editServer ? '/ssh/accounts' : account ? `/ssh/accounts/${editServer.id}` : `/servers/${editServer.id}`;
    try {
      const saved = await api<{ id: string; offerDesktop?: boolean }>(url, { method: editServer ? 'PUT' : 'POST', body: JSON.stringify({ ...body, authType: auth, executables }) });
      if (saved.offerDesktop) setDesktopAccount(editServer?.id ?? saved.id);
      else { onSaved(); onOpenChange(false); }
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  function finishDesktop() {
    onSaved(); onOpenChange(false);
  }
  async function installDesktop() {
    setBusy(true); setError('');
    try {
      await api(`/ssh/accounts/${desktopAccount}/desktop`, { method: 'POST' });
      finishDesktop();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function remove() {
    if (!editServer || !confirm(`Remove ${editServer.name} from Gate?`)) return;
    setBusy(true);
    try { await api(`/servers/${editServer.id}`, { method: 'DELETE' }); onSaved(); onOpenChange(false); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const connectionFields = <>
    <div className="flex gap-3">
      <label className="form-field flex-1">Host<Input name="host" required value={fields.host} onChange={(e) => field('host', e.target.value)} placeholder="192.168.1.10" /></label>
      <label className="form-field w-20">Port<Input name="port" type="number" min="1" max="65535" required value={fields.port} onChange={(e) => field('port', e.target.value)} /></label>
    </div>
    <label className="form-field">Username<Input name="username" required value={fields.username} onChange={(e) => field('username', e.target.value)} /></label>
    <label className="form-field">Authentication
      <SelectMenu aria-label="Authentication" value={auth} onValueChange={setAuth} options={authenticationOptions} />
    </label>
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
  if (desktopAccount) return <Dialog open={open} onOpenChange={value => { if (!value && !busy) finishDesktop(); }}>
    <DialogContent><DialogHeader><DialogTitle>macOS detected</DialogTitle>
      <DialogDescription>Install Gate for {fields.username} on {fields.name} so Antigravity and Claude Code can use the signed-in Mac desktop.</DialogDescription>
    </DialogHeader>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex justify-end gap-2"><Button variant="ghost" disabled={busy} onClick={finishDesktop}>Use SSH only</Button>
      <Button disabled={busy} onClick={() => void installDesktop()}>{busy ? 'Deploying…' : 'Deploy Gate'}</Button></div>
    </DialogContent></Dialog>;
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value); }}><DialogContent className="max-h-[90dvh] overflow-y-auto rounded-2xl">
    <DialogHeader><DialogTitle>{editServer ? 'Edit server' : 'Add server'}</DialogTitle>
      <DialogDescription>{account && editServer.desktopSocket ? 'Mac desktop Gate is deployed on this SSH account.'
        : editServer ? 'SSH connection settings.' : 'Connect over SSH to find your sessions.'}</DialogDescription></DialogHeader>
    {account && !!canInstall && <>
      <Button variant="outline" onClick={() => setShowTools(true)} disabled={busy}>AI tools</Button>
      {showTools && <AiTools accountId={editServer.id} onClose={() => setShowTools(false)} />}
    </>}
    <form key={editServer?.id ?? 'new'} onSubmit={save} className="space-y-4">
      {!editServer && <div className="form-field">
        <label htmlFor="ssh-host">SSH host</label>
        <SelectMenu id="ssh-host" value={mode === 'manual' ? '@manual' : alias} disabled={busy} className="h-10"
          placeholder={loadingHosts ? 'Reading SSH config…' : 'Choose an existing host…'} onValueChange={(value) => void chooseHost(value)}
          options={[...hosts.map((host) => ({ value: host, label: host })), { value: '@manual', label: 'Enter manually…' }]} />
        <p className="text-xs text-muted-foreground">From ~/.ssh/config on the machine running Gate.</p>
        {resolving && <p role="status" className="text-xs text-muted-foreground">Reading connection settings…</p>}
        {hostError && <p role="alert" className="break-words text-xs text-destructive">{hostError}</p>}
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
      {mode === 'manual' ? connectionFields : mode === 'config' && profile ? <details key={alias} open={!profile.identityFiles.length} className="rounded-lg border px-3 py-2">
        <summary className="cursor-pointer break-all text-sm text-muted-foreground">{fields.username}@{fields.host}:{fields.port}</summary>
        <div className="mt-3 space-y-4">{connectionFields}</div>
      </details> : null}
      {editServer && (account
        ? <details className="rounded-lg border px-3 py-2"><summary className="cursor-pointer text-sm">Tool paths</summary>
          <div className="mt-3 space-y-3">
            <p className="text-xs text-muted-foreground">Set an absolute path only if a tool is missing from the SSH login PATH.</p>
            {tools.map((tool) => <label key={tool.id} className="form-field">{tool.name} executable
              <Input key={currentOverride(tool)} name={`executable-${tool.id}`} defaultValue={currentOverride(tool)} placeholder={tool.executable} />
            </label>)}
          </div>
        </details>
        : <label className="form-field">Tool executable
          <Input name="executablePath" required defaultValue={editServer.executablePath || editServer.codexPath || editServer.tool || 'codex'} />
        </label>)}
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      <div className="flex justify-between gap-3">
        {editServer && <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()}>{!account && connections.length > 1 ? 'Remove tool' : 'Remove server'}</Button>}
        <Button className="ml-auto" disabled={busy || resolving || mode === 'choose' || mode === 'config' && !profile}>{busy ? (editServer && !account ? 'Saving…' : 'Checking SSH…') : 'Save server'}</Button>
      </div>
    </form>
  </DialogContent></Dialog>;
}
