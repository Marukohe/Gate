import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, post } from '@/lib/api';
import { useMonitorStore } from '@/stores/monitor-store';
import type { ToolInventory, ToolJob, ToolStatus } from '../../../../server/src/types';

const TerminalPane = lazy(() => import('@/components/terminal/TerminalPane'));
const progress = { checking: 'Checking…', installing: 'Installing…', verifying: 'Verifying…', done: '', failed: '' };

const toolsPath = (id: string) => `/servers/${encodeURIComponent(id)}/ai-tools`;

function versionLabel(tool: ToolStatus) {
  if (tool.state === 'error') return tool.error;
  if (tool.state === 'missing') {
    if (tool.companionVersion) return `CLI v${tool.companionVersion} · Install ACP bridge`;
    return tool.version ? 'Install the missing CLI' : 'Not installed';
  }
  const cli = tool.companionLatest ? `CLI v${tool.companionVersion} → v${tool.companionLatest}` : `CLI v${tool.companionVersion}`;
  const version = tool.latest ? `v${tool.version} → v${tool.latest}` : `v${tool.version}`;
  return tool.companionVersion ? `${cli} · ACP ${version}` : version;
}

export function AiTools({ accountId, toolId, owners, onSelect, onClose }: {
  accountId: string; toolId?: string; owners?: Map<string, string>; onSelect?: (serverId: string) => void; onClose: () => void;
}) {
  const servers = useMonitorStore(state => state.servers);
  const account = servers?.find(server => server.id === accountId);
  const [inventory, setInventory] = useState<ToolInventory>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState('');
  const [login, setLogin] = useState<ToolStatus>();
  const owner = (id: string) => owners?.get(id) ?? accountId;
  const loginAccount = login && owner(login.id);
  const terminal = useMemo(() => login && loginAccount && ({
    key: loginAccount + ':' + login.id, serverId: loginAccount, threadId: 'login:' + login.id, cwd: login.name,
  }), [loginAccount, login]);
  const accountIds = useMemo(() => owners ? [...new Set(owners.values())] : [accountId], [accountId, owners]);
  const jobs = servers?.filter(server => accountIds.includes(server.id)).flatMap(server =>
    server.installableTools?.filter(tool => tool.job && owner(tool.id) === server.id) ?? []) ?? [];
  const completed = jobs.filter(tool => tool.job?.phase === 'done').map(tool => tool.job?.id).join(',');
  const busy = !!pending || jobs.some(tool => tool.job && progress[tool.job.phase]);
  const unavailable = !account?.installableTools?.length || account.state === 'error';

  useEffect(() => {
    if (unavailable) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled(accountIds.map(id => api<ToolInventory>(toolsPath(id), { signal }))).then(results => {
      if (signal.aborted) return;
      const inventories = new Map<string, ToolInventory>();
      const errors: string[] = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') inventories.set(accountIds[index], result.value);
        else errors.push(result.reason.message);
      });
      const first = inventories.values().next().value;
      const tools = owners && [...owners].flatMap(([toolId, id]) =>
        inventories.get(id)?.tools.filter(tool => tool.id === toolId) ?? []);
      setInventory(first && tools ? { platform: first.platform, tools } : first);
      setError(errors.join(' '));
    });
    return () => controller.abort();
  }, [accountIds, owners, revision, completed, unavailable]);

  const connection = (tool: ToolStatus) => servers?.find(server => server.id ===
    (account?.gatewayId ? account.gatewayId + '~' + tool.connectionId : tool.connectionId));
  const selected = inventory?.tools.find(tool => tool.id === toolId);
  const ready = selected?.state === 'installed' ? connection(selected) : undefined;
  useEffect(() => {
    if (!busy && !login && !unavailable && ready?.state === 'connected') onSelect?.(ready.id);
  }, [busy, login, ready, unavailable, onSelect]);

  async function run(id: string, action: 'install' | 'connect' | 'update') {
    setPending(id);
    setError('');
    try {
      const target = owner(id);
      const job = await post<ToolJob>(toolsPath(target) + '/' + encodeURIComponent(id), { action });
      const { refresh } = useMonitorStore.getState();
      await refresh();
      // A monitor read that predated the POST may still have been in flight.
      const snapshot = useMonitorStore.getState().servers?.find(server => server.id === target);
      if (!snapshot?.installableTools?.some(tool => tool.job?.id === job.id)) await refresh();
    } catch (e) { setError((e as Error).message); }
    finally { setPending(''); }
  }
  function refresh() {
    setLogin(undefined);
    setInventory(undefined);
    setError('');
    setRevision(value => value + 1);
    void useMonitorStore.getState().refresh();
  }
  function signedIn() {
    if (login && !login.connectionId) void run(login.id, 'connect');
    refresh();
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className={`max-h-[90dvh] overflow-y-auto rounded-2xl ${login ? 'sm:max-w-3xl' : ''}`}>
      <DialogHeader className="min-w-0 pr-6 text-left">
        <DialogTitle>{login ? `Sign in · ${login.name}` : 'AI tools'}</DialogTitle>
        <DialogDescription className="break-all">{account && `${account.username}@${account.host}:${account.port ?? 22}`}
          {account?.gatewayName && ` · ${account.gatewayName}`}{inventory && ` · ${inventory.platform}`}</DialogDescription>
      </DialogHeader>
      {unavailable ? <p role="alert" className="text-sm">This SSH account is unavailable.</p> : login && terminal ? <>
        {login.hint && <p className="text-sm text-muted-foreground">{login.hint}</p>}
        <div className="flex h-[min(55dvh,28rem)] min-w-0 overflow-hidden rounded-lg border">
          <Suspense fallback={<p role="status">Opening terminal…</p>}>
            <TerminalPane open target={terminal} onEnd={refresh} onHide={refresh} onExit={signedIn} />
          </Suspense>
        </div>
      </> : <>
        {!inventory && !error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" />Checking tools…</p>}
        {inventory && <div className="min-w-0 divide-y rounded-xl border px-3">
          {inventory.tools.filter(tool => !toolId || tool.id === toolId).map(tool => {
            const current = connection(tool);
            const job = jobs.find(item => item.id === tool.id)?.job;
            const phase = pending === tool.id ? 'Checking…' : job && progress[job.phase];
            const installed = tool.state === 'installed' || tool.state === 'signin';
            const needsLogin = tool.state === 'signin' || /sign in|authenticate/i.test(current?.error ?? '');
            const showLogin = installed && !tool.loginUnavailable && (needsLogin || !tool.signedIn);
            return <div key={tool.id} className="py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-medium">{tool.name}</div>
                  <div className="text-xs text-muted-foreground">{versionLabel(tool)}
                    {needsLogin ? ' · Sign in required' : tool.signedIn === false ? ' · Not signed in'
                      : current?.state === 'connecting' ? ' · Connecting…' : ''}</div>
                </div>
                {phase ? <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <LoaderCircle className="size-3.5 animate-spin" />{phase}</span>
                  : <div className="flex flex-wrap items-center gap-2">
                    {tool.state === 'missing' && <Button size="sm" disabled={busy} onClick={() => void run(tool.id, 'install')}>Install</Button>}
                    {showLogin && <Button size="sm" variant={needsLogin ? 'default' : 'ghost'} disabled={busy}
                      onClick={() => setLogin(tool)}>Sign in</Button>}
                    {installed && !tool.connectionId && !needsLogin && <Button size="sm" disabled={busy}
                      onClick={() => void run(tool.id, 'connect')}>Connect</Button>}
                    {(tool.latest || tool.companionLatest) && <Button size="sm" variant="outline" disabled={busy}
                      onClick={() => void run(tool.id, 'update')}>Update</Button>}
                  </div>}
              </div>
              {tool.state === 'missing' && !tool.companionVersion && <p className="mt-1 text-xs text-muted-foreground">
                {tool.source} · Official installer</p>}
              {installed && tool.loginUnavailable && needsLogin && <p className="mt-1 text-xs text-muted-foreground">
                Update the Mac desktop Gate to sign in here.</p>}
              {(job?.error || current?.error && !needsLogin) && !phase &&
                <p role="alert" className="mt-2 break-words text-xs text-destructive">{job?.error || current?.error}</p>}
            </div>;
          })}
        </div>}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {(inventory || error) && <div className="flex items-center justify-end gap-2">
          {busy && <span className="mr-auto text-xs text-muted-foreground">Continues in the background.</span>}
          <Button variant="ghost" size="sm" disabled={busy} onClick={refresh}><RefreshCw />Refresh</Button>
        </div>}
      </>}
    </DialogContent>
  </Dialog>;
}
