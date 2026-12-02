import { useEffect, useEffectEvent, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { api, ApiError, post } from '@/lib/api';
import { useSessionViewStore } from '@/stores/session-view-store';
import type { Gateway, GateUpdateStatus, PublicServer } from '../../../../server/src/types';

const unsentWork = ({ views, drafts }: ReturnType<typeof useSessionViewStore.getState>) =>
  Object.values(views).some((view) => view.text || view.images.length || view.busy) ||
  Object.values(drafts).some((draft) => draft.text || draft.busy);

async function reloadUpdatedPage() {
  const serviceWorker = navigator.serviceWorker;
  if (serviceWorker) {
    const previous = serviceWorker.controller;
    const registration = await serviceWorker.getRegistration().catch(() => undefined);
    await registration?.update().catch(() => {});
    if (previous && previous === serviceWorker.controller && (registration?.installing || registration?.waiting)) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          serviceWorker.removeEventListener('controllerchange', finish);
          resolve();
        };
        const timeout = setTimeout(finish, 5_000);
        serviceWorker.addEventListener('controllerchange', finish, { once: true });
      });
    }
  }
  if (!unsentWork(useSessionViewStore.getState())) window.location.reload();
}

const progress: Partial<Record<GateUpdateStatus['phase'], string>> = {
  checking: 'Checking GitHub for updates…',
  installing: 'Installing the new version…',
  waiting: 'Waiting for active tasks and terminals to finish.',
  restarting: 'Restarting Gate. The page will reconnect automatically.',
};
const availableVersion = ({ latestVersion, version }: GateUpdateStatus) =>
  latestVersion && latestVersion.localeCompare(version, 'en', { numeric: true }) > 0 ? latestVersion : null;
type UpdateAction = 'check' | 'install';
type PeerUpdate = {
  status?: GateUpdateStatus | null;
  readError?: string;
  actionError?: string;
  action?: UpdateAction;
};
const updatePath = (id: string) => `/gateways/${encodeURIComponent(id)}/update`;
const idlePeer = (row?: PeerUpdate) => row?.status && !row.readError && !row.action && !progress[row.status.phase] ? row.status : null;

function peerStatus(row?: PeerUpdate) {
  const status = row?.status;
  const running = status && progress[status.phase];
  if (row?.action) return 'Sending request…';
  if (row?.readError) return running && status.phase !== 'checking' ? 'Waiting for Gate to reconnect…' : row.readError;
  if (status === null) return 'Web updates unavailable.';
  if (!status) return 'Reading update status…';
  const available = availableVersion(status);
  return running ?? (available ? `Version ${available} available` : status.latestVersion ? 'Up to date' : 'Check for a release');
}

function GatewayUpdates({ gateways }: { gateways: Gateway[] }) {
  const [rows, setRows] = useState<Record<string, PeerUpdate>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const read = useEffectEvent(async (signal: AbortSignal) => {
    await Promise.all(gateways.map(async ({ id }) => {
      const before = rows[id];
      if (before?.action) return;
      let patch: PeerUpdate;
      try {
        const status = await api<GateUpdateStatus | null>(updatePath(id), { signal });
        patch = { status, readError: undefined };
        if (status && (progress[status.phase] || (before?.status && status.version !== before.status.version))) {
          patch.actionError = undefined;
        }
      } catch (error) { patch = { readError: (error as Error).message }; }
      // Ignore a read that started before the user submitted an action for this Gate.
      if (!signal.aborted) setRows((current) => current[id] === before ? { ...current, [id]: { ...before, ...patch } } : current);
    }));
  });
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await read(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  const ready = gateways.flatMap(({ id }) => {
    const status = idlePeer(rows[id]);
    return status ? [{ id, status }] : [];
  });
  const chosen = ready.filter(({ id, status }) => selected.includes(id) && availableVersion(status));
  async function perform(action: UpdateAction, targets: typeof ready) {
    await Promise.all(targets.map(async ({ id, status }) => {
      const patch = (change: Partial<PeerUpdate>) =>
        setRows((current) => ({ ...current, [id]: { ...current[id], ...change } }));
      patch({ action, actionError: undefined });
      try {
        await post(updatePath(id), { action });
        patch({ status: { ...status, phase: action === 'install' ? 'installing' : 'checking', error: undefined }, action: undefined });
        if (action === 'install') setSelected((current) => current.filter((key) => key !== id));
      } catch (error) {
        patch({ actionError: (error as Error).message, action: undefined, readError: 'Refreshing update status…' });
      }
    }));
  }

  return <section aria-label="Gateway updates" className="space-y-3">
    <h3 className="text-sm font-medium">Gateways</h3>
    <ul className="max-h-[40dvh] divide-y overflow-y-auto rounded-lg border">
      {gateways.map(({ id, name }) => {
        const row = rows[id];
        const status = row?.status;
        const idle = idlePeer(row);
        const available = status && availableVersion(status);
        const error = row?.actionError || status?.error;
        return <li key={id} className="px-3 py-2.5">
          <label className="flex items-start gap-2.5">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" aria-label={name}
              disabled={!idle || !available} checked={!!idle && !!available && selected.includes(id)} onChange={(event) => {
                const checked = event.target.checked;
                setSelected((current) => checked ? [...current, id] : current.filter((key) => key !== id));
              }} />
            <span className="min-w-0 break-words text-sm">
              <span className="font-medium">{name}</span>
              {status && <span className="ml-2 text-xs text-muted-foreground">v{status.version}</span>}
              <span className="mt-0.5 block text-xs text-muted-foreground" role="status">{peerStatus(row)}</span>
              {error && <span className="mt-0.5 block text-xs text-destructive" role="alert">{error}</span>}
            </span>
          </label>
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="outline" disabled={!ready.length} onClick={() => void perform('check', ready)}>Check gateways</Button>
      <Button disabled={!chosen.length} onClick={() => void perform('install', chosen)}>
        Update selected{chosen.length ? ` (${chosen.length})` : ''}
      </Button>
    </div>
  </section>;
}

function DesktopUpdate({ account }: { account: PublicServer }) {
  const [result, setResult] = useState<'current' | 'confirm' | 'updated'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function update() {
    setBusy(true); setError('');
    try {
      const response = await post<{ result: 'current' | 'confirm' | 'updated' }>(
        `/ssh/accounts/${encodeURIComponent(account.id)}/desktop/update`, { confirmLegacyRestart: result === 'confirm' });
      setResult(response.result);
    } catch (e) {
      setResult(undefined);
      setError(e instanceof ApiError && e.status === 404 && e.message === 'Not found'
        ? 'Restart the main Gate with the updated server code to enable Mac desktop updates.'
        : (e as Error).message);
    }
    finally { setBusy(false); }
  }
  return <li className="space-y-1 px-3 py-2.5">
    <div className="flex items-center justify-between gap-2"><span className="truncate text-sm font-medium">{account.name}</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void update()}>{busy ? 'Updating…'
        : result === 'confirm' ? 'Restart and update' : 'Update'}</Button></div>
    {result && <p role="status" className="text-xs text-muted-foreground">{result === 'current' ? 'Up to date with this Gate.'
      : result === 'updated' ? 'Updated and reconnected.'
        : 'This older desktop Gate cannot check for active turns. Restarting it can interrupt Claude Code or Antigravity.'}</p>}
    {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
  </li>;
}

export function GateUpdate({ gateways, desktops }: { gateways: Gateway[]; desktops: PublicServer[] }) {
  const [status, setStatus] = useState<GateUpdateStatus | null>();
  const [readFailed, setReadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState<string | null>(null);
  const [installed, setInstalled] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const draftPending = useSessionViewStore(unsentWork);

  useEffect(() => {
    const controller = new AbortController();
    const get = () => api<GateUpdateStatus | null>('/update', { signal: controller.signal });
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await get();
        if (controller.signal.aborted) return;
        setStatus(next);
        setReadFailed(false);
        if (next === null && !requested) return;
        if (requested && next?.version && next.version !== requested) {
          setRequested(null);
          setInstalled(next.version);
          if (!unsentWork(useSessionViewStore.getState())) void reloadUpdatedPage();
          return;
        }
        if (requested && next?.phase === 'failed') setRequested(null);
      } catch { if (!controller.signal.aborted) setReadFailed(true); }
      if (!controller.signal.aborted && (open || requested)) timer = setTimeout(() => void read(), 1_000);
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, requested]);

  async function perform(action: UpdateAction) {
    if (!status || sending || requested) return;
    setSending(true);
    setError('');
    try {
      await post('/update', { action });
      if (action === 'install') setRequested(status.version);
    } catch (error) { setError((error as Error).message); }
    finally { setSending(false); }
  }

  const message = status && progress[status.phase];
  const available = status && availableVersion(status);
  const busy = !!message || !!requested || sending;
  return <Dialog open={open} onOpenChange={(next) => {
    setOpen(next);
    if (next && status && !busy && !installed) void perform('check');
  }}>
    <DialogTrigger asChild>
      <Button variant="ghost" size="icon-sm" title="Update Gate" aria-label="Update Gate"><Download /></Button>
    </DialogTrigger>
    <DialogContent className="max-h-[min(42rem,calc(100dvh-2rem))] grid-cols-1 overflow-y-auto">
      <DialogHeader className="pr-4">
        <DialogTitle>Update Gate</DialogTitle>
        <DialogDescription>{gateways.length || desktops.length ? 'Manage updates for this Gate and connected Gateways.'
          : status ? `Current version ${status.version}` : 'This Gate'}</DialogDescription>
      </DialogHeader>
      {!status && <p role="status" className="text-sm text-muted-foreground">{readFailed
        ? 'Could not read the update status. Retrying…' : status === undefined ? 'Reading update status…'
          : <>To update this Gate from the browser, start it with the globally installed <code>gate</code> command.</>}</p>}
      {status && <section aria-label="This Gate update" className="space-y-3">
        {!!gateways.length && <h3 className="text-sm font-medium">This Gate <span className="ml-1 text-xs text-muted-foreground">v{status.version}</span></h3>}
        {(error || status.error) && <p role="alert" className="break-words text-sm text-destructive">{error || status.error}</p>}
        <p role="status" className="text-sm text-muted-foreground">{installed
          ? draftPending ? `Version ${installed} is ready. Reload after sending or clearing your drafts.` : `Version ${installed} is ready.`
          : message || (requested ? 'Starting update…' : available ? `Version ${available} is available.`
            : status.latestVersion ? 'Gate is up to date.' : 'Check for a new release.')}</p>
        <div className="flex justify-end gap-2">
          {installed ? <Button disabled={draftPending} onClick={() => void reloadUpdatedPage()}>Reload page</Button> : <>
            <Button variant="outline" disabled={busy} onClick={() => void perform('check')}>Check again</Button>
            {available && <Button disabled={busy} onClick={() => void perform('install')}>Install update</Button>}
          </>}
        </div>
      </section>}
      {!!gateways.length && <GatewayUpdates gateways={gateways} />}
      {!!desktops.length && <section aria-label="Mac desktop Gateways" className="space-y-2">
        <h3 className="text-sm font-medium">Mac desktop Gateways</h3>
        <p className="text-xs text-muted-foreground">Install the desktop build shipped with this Gate.</p>
        <ul className="divide-y rounded-lg border">{desktops.map(account => <DesktopUpdate key={account.id} account={account} />)}</ul>
      </section>}
    </DialogContent>
  </Dialog>;
}
