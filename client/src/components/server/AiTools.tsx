import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/frame';
import { api, post } from '@/lib/api';
import { endpointLabel } from '@/lib/server-groups';
import { useMonitorStore } from '@/stores/monitor-store';
import type { ToolInventory, ToolJob, ToolStatus } from '@shared/types';

const TerminalPane = lazy(() => import('@/components/terminal/TerminalPane'));
const progress = { checking: 'Checking…', installing: 'Installing…', verifying: 'Verifying…', done: '', failed: '' };

const toolsPath = (id: string) => `/servers/${encodeURIComponent(id)}/ai-tools`;

function versionLabel(tool: ToolStatus) {
  if (tool.state === 'error') return tool.error;
  if (tool.state === 'missing') return tool.version ? 'Install the missing CLI' : 'Not installed';
  return tool.latest ? `v${tool.version} → v${tool.latest}` : `v${tool.version}`;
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
  const where = account && endpointLabel(account.username, account.host, account.port);
  return <Frame title={login ? `Sign in to ${login.name}` : 'AI tools'} note={where} about={[where, account?.gatewayName, inventory?.platform].filter(Boolean).join(' · ')}
    view={login ? `login:${login.id}` : 'list'} size={login ? 'lg' : 'md'} error={error} onClose={onClose}
    actions={!login && !unavailable && <Button variant="ghost" size="icon-sm" aria-label="Check again" title="Check again" disabled={busy || !inventory && !error} onClick={refresh}><RefreshCw /></Button>}>
      {unavailable ? <p role="alert" className="frame-error py-3">This SSH account is unavailable.</p> : login && terminal ? <>
        {login.hint && <p className="field-help py-2">{login.hint}</p>}
        <div className="my-2 flex h-[min(55dvh,28rem)] min-w-0 overflow-hidden rounded-md border">
          <Suspense fallback={<p role="status">Opening terminal…</p>}>
            <TerminalPane open target={terminal} onEnd={refresh} onHide={refresh} onExit={signedIn} />
          </Suspense>
        </div>
      </> : <>
        {!inventory && !error && <p role="status" className="field-help flex items-center justify-center gap-2 py-8">
          <LoaderCircle className="size-4 motion-safe:animate-spin" />Checking tools…</p>}
        {inventory && <ul className="gate-rows">
          {inventory.tools.filter(tool => !toolId || tool.id === toolId).map(tool => {
            const current = connection(tool);
            const job = jobs.find(item => item.id === tool.id)?.job;
            const phase = pending === tool.id ? 'Checking…' : job && progress[job.phase];
            const installed = tool.state === 'installed' || tool.state === 'signin';
            const needsLogin = tool.state === 'signin' || (tool.signedIn !== true && /sign in|authenticate/i.test(current?.error ?? ''));
            const showLogin = installed && (needsLogin || tool.signedIn === false ||
              (tool.signedIn === undefined && (!tool.connectionId || current?.state === 'error')));
            const failure = !phase && (job?.error || !needsLogin && current?.error);
            return <li key={tool.id} className="gate-row" data-off={tool.state === 'missing' ? '' : undefined}>
              <div className="gate-row-main">
                <p className="gate-row-name">{tool.name}</p>
                <p className="gate-row-note" title={tool.state === 'missing' ? `${tool.source} · Official installer` : undefined}>{versionLabel(tool)}
                  {needsLogin ? ' · Sign in required' : tool.signedIn === false ? ' · Not signed in' : current?.state === 'connecting' ? ' · Connecting…' : ''}</p>
                {failure && <p role="alert" className="gate-row-note" data-bad="">{failure}</p>}
              </div>
              {phase ? <span role="status" className="field-help flex shrink-0 items-center gap-1.5"><LoaderCircle className="size-3.5 motion-safe:animate-spin" />{phase}</span>
                : <div className="gate-row-actions">
                  {tool.state === 'missing' && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(tool.id, 'install')}>Install</Button>}
                  {showLogin && <Button size="sm" variant="outline" disabled={busy} onClick={() => setLogin(tool)}>Sign in</Button>}
                  {installed && !tool.connectionId && !needsLogin && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(tool.id, 'connect')}>Connect</Button>}
                  {tool.latest && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(tool.id, 'update')}>Update</Button>}
                </div>}
            </li>;
          })}
        </ul>}
        {busy && <p className="field-help py-2">Continues in the background.</p>}
      </>}
  </Frame>;
}
