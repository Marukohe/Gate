import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Download, LoaderCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { api, post } from '@/lib/api';
import { focusMovedOn } from '@/lib/utils';
import { groupServers } from '@/lib/server-groups';
import { collectToolUpdates, isToolJobActive, type ToolUpdateItem } from '@/lib/tool-updates';
import { useMonitorStore } from '@/stores/monitor-store';
import { useSessionViewStore } from '@/stores/session-view-store';
import { useUIStore } from '@/stores/ui-store';
import type { Gateway, GateUpdateStatus, ToolJob } from '@shared/types';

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

const toolProgress: Record<ToolJob['phase'], string> = {
  checking: 'Checking…',
  installing: 'Installing…',
  verifying: 'Verifying…',
  done: '',
  failed: '',
};

function ToolUpdatesSection({ updates }: { updates: ToolUpdateItem[] }) {
  const servers = useMonitorStore((state) => state.servers);
  const skipToolUpdate = useUIStore((state) => state.skipToolUpdate);
  const clearSkippedToolUpdate = useUIStore((state) => state.clearSkippedToolUpdate);
  const [selected, setSelected] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [queued, setQueued] = useState<ToolUpdateItem[]>([]);
  const startingAccounts = useRef(new Set<string>());
  const completedJobs = useMemo(() => (servers ?? [])
    .flatMap((server) => server.installableTools ?? [])
    .filter((tool) => tool.job?.phase === 'done' && tool.job.id)
    .map((tool) => tool.job!.id), [servers]);
  const seenDoneJobs = useRef<Set<string> | null>(null);

  async function checkTools() {
    if (checking) return;
    setChecking(true);
    setCheckError('');
    try {
      await post('/ai-tools/check', {});
      await useMonitorStore.getState().refresh();
    } catch (error) {
      setCheckError((error as Error).message);
    } finally {
      setChecking(false);
    }
  }
  const recheckAfterJob = useEffectEvent(() => { void checkTools(); });

  // Automatically re-check installed versions whenever a tool update job finishes so updated items leave the list.
  useEffect(() => {
    if (seenDoneJobs.current === null) {
      seenDoneJobs.current = new Set(completedJobs);
      return;
    }
    let newlyDone = false;
    for (const id of completedJobs) {
      if (!seenDoneJobs.current.has(id)) {
        seenDoneJobs.current.add(id);
        newlyDone = true;
      }
    }
    if (newlyDone) recheckAfterJob();
  }, [completedJobs]);

  const activeAccounts = useMemo(() => {
    const busy = new Set<string>();
    for (const item of updates) {
      if (isToolJobActive(item.job)) busy.add(item.accountId);
    }
    return busy;
  }, [updates]);

  const startOne = useEffectEvent(async (item: ToolUpdateItem) => {
    startingAccounts.current.add(item.accountId);
    clearSkippedToolUpdate(item.key);
    setRowErrors((current) => {
      if (!(item.key in current)) return current;
      const next = { ...current };
      delete next[item.key];
      return next;
    });
    try {
      const path = `/servers/${encodeURIComponent(item.accountId)}/ai-tools/${encodeURIComponent(item.toolId)}`;
      await post<ToolJob>(path, { action: 'update' });
      await useMonitorStore.getState().refresh();
    } catch (error) {
      setRowErrors((current) => ({ ...current, [item.key]: (error as Error).message }));
    } finally {
      startingAccounts.current.delete(item.accountId);
    }
  });

  // Run queued updates sequentially per SSH account because ToolManager serializes installs per account.
  useEffect(() => {
    if (!queued.length) return;
    const ready: ToolUpdateItem[] = [];
    const claimedAccounts = new Set<string>();
    for (const item of queued) {
      if (activeAccounts.has(item.accountId) || startingAccounts.current.has(item.accountId) || claimedAccounts.has(item.accountId)) continue;
      claimedAccounts.add(item.accountId);
      ready.push(item);
    }
    if (!ready.length) return;
    const readyKeys = new Set(ready.map((item) => item.key));
    setQueued((current) => current.filter((item) => !readyKeys.has(item.key)));
    for (const item of ready) void startOne(item);
  }, [queued, activeAccounts]);

  const updatable = updates.filter((item) =>
    !item.busy && !isToolJobActive(item.job) && !queued.some((q) => q.key === item.key) &&
    !!item.version && !!item.latest && item.latest !== item.version);
  const selectable = updatable.filter((item) => !item.skipped);
  const allSelected = selectable.length > 0 && selectable.every((item) => selected.includes(item.key));
  const chosen = updatable.filter((item) => selected.includes(item.key));

  function updateSelected() {
    if (!chosen.length) return;
    setSelected((current) => current.filter((key) => !chosen.some((item) => item.key === key)));
    setQueued((current) => {
      const existing = new Set(current.map((item) => item.key));
      return [...current, ...chosen.filter((item) => !existing.has(item.key))];
    });
  }

  return <section aria-label="AI tool updates" className="space-y-2">
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-medium">AI tools</h3>
      {selectable.length > 0 && (
        <Button size="xs" variant="ghost" onClick={() => setSelected(allSelected ? [] : selectable.map((item) => item.key))}>
          {allSelected ? 'Clear selection' : `Select all (${selectable.length})`}
        </Button>
      )}
    </div>
    {updates.length > 0 ? <ul className="max-h-[40dvh] divide-y overflow-y-auto rounded-lg border">
      {updates.map((item) => {
        const running = isToolJobActive(item.job);
        const isQueued = queued.some((entry) => entry.key === item.key);
        const canSelect = !item.busy && !running && !isQueued && !!item.version && !!item.latest && item.latest !== item.version;
        const checked = selected.includes(item.key);
        const error = rowErrors[item.key] || item.job?.error;
        const phase = running && item.job ? toolProgress[item.job.phase] : isQueued ? 'Queued…' : '';
        return <li key={item.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-2.5">
          <label className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 has-[:enabled]:cursor-pointer">
            <Checkbox className="mt-0.5" aria-label={`${item.toolName} on ${item.serverName}`}
              disabled={!canSelect && !checked} checked={checked}
              onChange={(event) => {
                setSelected((current) => event.target.checked ? [...current, item.key] : current.filter((key) => key !== item.key));
              }} />
            <span className="min-w-0 break-words text-sm">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium leading-5">
                <span>{item.toolName}</span>
                {item.version && item.latest && item.latest !== item.version && (
                  <span className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground">
                    v{item.version} → v{item.latest}
                  </span>
                )}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {item.serverName}{item.gatewayName ? ` · ${item.gatewayName}` : ''}
                {phase ? <span className="ml-2 inline-flex items-center gap-1" role="status">
                  <LoaderCircle className="size-3 motion-safe:animate-spin" />{phase}
                </span> : item.busy ? ' · Busy (waiting for active session)'
                  : item.skipped ? ' · Skipped' : ''}
              </span>
              {error && !phase && <span className="mt-0.5 block text-xs text-destructive" role="alert">{error}</span>}
            </span>
          </label>
          {!phase && item.version && item.latest && item.latest !== item.version && (
            item.skipped ? <Button size="xs" variant="ghost" onClick={() => clearSkippedToolUpdate(item.key)}>Restore</Button>
              : <Button size="xs" variant="ghost" onClick={() => {
                setSelected((current) => current.filter((key) => key !== item.key));
                skipToolUpdate(item.key, item.latest);
              }}>Skip</Button>
          )}
        </li>;
      })}
    </ul> : <p className="rounded-lg border px-3 py-2.5 text-xs text-muted-foreground">All connected AI tools are up to date.</p>}
    {checkError && <p role="alert" className="break-words text-xs text-destructive">{checkError}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkTools()}>
        {checking ? <><LoaderCircle className="size-3.5 motion-safe:animate-spin" />Checking…</> : 'Check tools'}
      </Button>
      {updates.length > 0 && <Button size="sm" disabled={!chosen.length} onClick={updateSelected}>
        Update selected{chosen.length ? ` (${chosen.length})` : ''}
      </Button>}
    </div>
  </section>;
}

// The header shows this button only while there is something to install or follow. Settings always opens the same dialog.
export function GateUpdate({ gateways, open, onOpenChange, onNote, onFocusFallback }: {
  gateways: Gateway[]; open: boolean; onOpenChange: (open: boolean) => void; onNote: (note: string) => void; onFocusFallback: () => void;
}) {
  const servers = useMonitorStore((state) => state.servers);
  const skippedToolUpdates = useUIStore((state) => state.skippedToolUpdates);
  const groups = useMemo(() => groupServers(servers ?? []), [servers]);
  const hasToolAccounts = useMemo(
    () => groups.some((group) => group.accounts.some((account) => !!account.installableTools?.length)),
    [groups],
  );
  const toolUpdates = useMemo(() => collectToolUpdates(groups, skippedToolUpdates), [groups, skippedToolUpdates]);
  const unskippedToolUpdates = useMemo(
    () => toolUpdates.filter((item) => !item.skipped && !!item.version && !!item.latest && item.latest !== item.version),
    [toolUpdates],
  );
  const [status, setStatus] = useState<GateUpdateStatus | null>();
  const [readFailed, setReadFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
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
  const hasBadge = !!available || unskippedToolUpdates.length > 0;
  const note = busy ? 'Updating…' : available ? `v${available} available` : unskippedToolUpdates.length
    ? `${unskippedToolUpdates.length} tool update${unskippedToolUpdates.length > 1 ? 's' : ''}` : status?.latestVersion ? 'Up to date' : status ? `v${status.version}` : '';
  useEffect(() => onNote(note), [note, onNote]);
  // Each opening asks for a newer release once.
  const checkOnOpen = useEffectEvent(() => { if (status && !busy && !installed) void perform('check'); });
  useEffect(() => { if (open) checkOnOpen(); }, [open]);
  const triggerTitle = available && unskippedToolUpdates.length
    ? `Update Gate · Gate v${available} and ${unskippedToolUpdates.length} AI tool update${unskippedToolUpdates.length > 1 ? 's' : ''} available`
    : unskippedToolUpdates.length
      ? `Update Gate · ${unskippedToolUpdates.length} AI tool update${unskippedToolUpdates.length > 1 ? 's' : ''} available`
      : available ? `Update Gate · v${available} available` : 'Update Gate';
  return <Dialog open={open} onOpenChange={onOpenChange}>
    {(hasBadge || busy || installed) && <DialogTrigger asChild>
      <Button ref={trigger} variant="ghost" size="icon-sm" className="relative" title={triggerTitle} aria-label="Update Gate">
        <Download />
        {hasBadge && <span aria-hidden="true" className="update-dot" />}
      </Button>
    </DialogTrigger>}
    <DialogContent onCloseAutoFocus={(event) => { if (!trigger.current && !focusMovedOn(event)) { event.preventDefault(); onFocusFallback(); } }} className="max-h-[min(42rem,calc(100dvh-2rem))] min-w-0 grid-cols-1 overflow-y-auto p-4 sm:p-5">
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
      {(hasToolAccounts || toolUpdates.length > 0) && <ToolUpdatesSection updates={toolUpdates} />}
    </DialogContent>
  </Dialog>;
}
