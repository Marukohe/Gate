import { useEffect, useEffectEvent, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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

function Version({ version }: { version: string }) {
  return <span title="Installed version" className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground">
    v{version}
  </span>;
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
  const selectedReady = ready.filter(({ id }) => selected.includes(id));
  const hasSelection = gateways.some(({ id }) => selected.includes(id));
  const checkTargets = hasSelection ? selectedReady : ready;
  const chosen = selectedReady.filter(({ status }) => availableVersion(status));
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

  return <section aria-label="Gateway updates" className="space-y-2">
    <h3 className="text-sm font-medium">Gateways</h3>
    <ul className="max-h-[40dvh] divide-y overflow-y-auto rounded-lg border">
      {gateways.map(({ id, name }) => {
        const row = rows[id];
        const status = row?.status;
        const idle = idlePeer(row);
        const checked = selected.includes(id);
        const error = row?.actionError || status?.error;
        return <li key={id}>
          <label className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 px-3 py-2.5 has-[:enabled]:cursor-pointer has-[:enabled]:hover:bg-accent/50">
            <Checkbox className="mt-0.5" aria-label={name} disabled={!idle && !checked} checked={checked}
              onChange={(event) => {
                setSelected((current) => event.target.checked ? [...current, id] : current.filter((key) => key !== id));
              }} />
            <span className="min-w-0 break-words text-sm">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium leading-5">
                <span>{name}</span>{status && <Version version={status.version} />}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground" role="status">{peerStatus(row)}</span>
              {error && <span className="mt-0.5 block text-xs text-destructive" role="alert">{error}</span>}
            </span>
          </label>
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap justify-end gap-2">
      <Button size="sm" variant="outline" disabled={!checkTargets.length} onClick={() => void perform('check', checkTargets)}>
        {hasSelection ? 'Check selected' : 'Check gateways'}
      </Button>
      <Button size="sm" disabled={!chosen.length} onClick={() => void perform('install', chosen)}>
        Update selected{chosen.length ? ` (${chosen.length})` : ''}
      </Button>
    </div>
  </section>;
}

function DesktopUpdate({ account }: { account: PublicServer }) {
  const [result, setResult] = useState<'current' | 'confirm' | 'updated'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [release, setRelease] = useState<{ version?: string; build?: string } | null>();
  const path = `/ssh/accounts/${encodeURIComponent(account.id)}/desktop/update`;
  useEffect(() => {
    const controller = new AbortController();
    void api<{ version?: string; build?: string }>(path, { signal: controller.signal }).then(
      value => { if (!controller.signal.aborted) setRelease(value); },
      () => { if (!controller.signal.aborted) setRelease(null); },
    );
    return () => controller.abort();
  }, [path, result]);
  async function update() {
    setBusy(true); setError('');
    try {
      const response = await post<{ result: 'current' | 'confirm' | 'updated' }>(
        path, { confirmLegacyRestart: result === 'confirm' });
      setResult(response.result);
    } catch (e) {
      setResult(undefined);
      setError(e instanceof ApiError && e.status === 404 && e.message === 'Not found'
        ? 'Restart the main Gate with the updated server code to enable Mac desktop updates.'
        : (e as Error).message);
    }
    finally { setBusy(false); }
  }
  return <li className="space-y-2 px-3 py-2.5">
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <h4 className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-sm font-medium">
          <span className="min-w-0">{account.name}</span>
          {release?.version ? <Version version={release.version} /> : release?.build &&
            <span title={release.build} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground">
              Build {release.build.slice(0, 8)}
            </span>}
        </h4>
        <p role="status" className="text-xs text-muted-foreground">{busy ? 'Updating over SSH…' : result === 'current' ? 'Up to date with this Gate.'
          : result === 'updated' ? 'Updated and reconnected.'
            : release === undefined ? 'Reading version…' : !release?.version && !release?.build ? 'Version unavailable' : 'Desktop Gate'}</p>
      </div>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void update()}>
        {result === 'confirm' ? 'Restart and update' : 'Update'}
      </Button>
    </div>
    {result === 'confirm' && <p className="text-xs text-muted-foreground">
      This older desktop Gate cannot check for active turns. Restarting it can interrupt Claude Code or Antigravity.
    </p>}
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
    <DialogContent className="max-h-[min(42rem,calc(100dvh-2rem))] min-w-0 grid-cols-1 overflow-y-auto p-4 sm:p-5">
      <DialogHeader className="pr-6 text-left">
        <DialogTitle>Update Gate</DialogTitle>
        <DialogDescription className="sr-only">Installed versions and updates for Gate instances.</DialogDescription>
      </DialogHeader>
      <section aria-label="This Gate update" className="space-y-2 rounded-lg border px-3 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
              This Gate {status && <Version version={status.version} />}
            </h3>
            <p role="status" className="break-words text-xs text-muted-foreground">{installed
              ? draftPending ? 'Update installed. Send or clear drafts to reload.' : 'Update installed.'
              : requested && readFailed ? 'Waiting for Gate to reconnect…'
              : readFailed ? 'Could not read update status.'
              : status === undefined ? 'Reading update status…'
              : status === null ? 'Web updates disabled.'
              : message || (requested ? 'Starting update…' : available ? `Version ${available} available`
                : status.latestVersion ? 'Up to date' : 'Check for a release')}</p>
          </div>
          {installed ? <Button size="sm" disabled={draftPending} onClick={() => void reloadUpdatedPage()}>Reload page</Button>
            : status && <div className="flex shrink-0 items-center gap-1">
              <Button size={available ? 'icon-sm' : 'sm'} variant={available ? 'ghost' : 'outline'} aria-label="Check for updates"
                title="Check for updates" disabled={busy} onClick={() => void perform('check')}>
                {available ? <RefreshCw /> : 'Check'}
              </Button>
              {available && <Button size="sm" disabled={busy} onClick={() => void perform('install')}>Update</Button>}
            </div>}
        </div>
        {(error || status?.error) && <p role="alert" className="break-words text-xs text-destructive">{error || status?.error}</p>}
        {status === null && <p className="text-xs text-muted-foreground">Start this instance with the installed <code>gate</code> command to enable web updates.</p>}
      </section>
      {!!gateways.length && <GatewayUpdates gateways={gateways} />}
      {!!desktops.length && <section aria-label="Mac desktop Gateways" className="space-y-2">
        <h3 className="text-sm font-medium">Mac desktop Gateways</h3>
        <ul className="divide-y rounded-lg border">{desktops.map(account => <DesktopUpdate key={account.id} account={account} />)}</ul>
      </section>}
    </DialogContent>
  </Dialog>;
}
