import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Frame } from '@/components/ui/frame';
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
  if (row?.readError) return running && status.phase !== 'checking' ? 'Waiting for Gate to reconnect…' : 'Unavailable';
  if (status === null) return 'Web updates unavailable.';
  if (!status) return 'Reading update status…';
  const available = availableVersion(status);
  return running ?? (available ? `v${available} available` : status.latestVersion ? 'Up to date' : 'Check for a release');
}

function Version({ version }: { version: string }) {
  return <span title="Installed version" className="ml-1.5 text-xs font-normal text-muted-foreground tabular-nums">v{version}</span>;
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

  return <section aria-label="Gateway updates">
    <div className="frame-part"><h3>Other Gates</h3>
      <span>{chosen.length > 0 && <Button size="sm" variant="outline" className="text-foreground" onClick={() => void perform('install', chosen)}>Update {chosen.length} selected</Button>}
        <Button size="sm" variant="ghost" disabled={!checkTargets.length} onClick={() => void perform('check', checkTargets)}>Check</Button></span></div>
    <ul className="gate-rows">
      {gateways.map(({ id, name }) => {
        const row = rows[id];
        const status = row?.status;
        const idle = idlePeer(row);
        const checked = selected.includes(id);
        const reconnecting = Boolean(row?.readError && status && progress[status.phase] && status.phase !== 'checking');
        const error = row?.actionError || status?.error || (!reconnecting ? row?.readError : undefined);
        const statusText = peerStatus(row);
        const longStatus = Boolean(status && progress[status.phase]);
        return <li key={id}><label className="gate-row">
          <Checkbox aria-label={name} disabled={!idle && !checked} checked={checked}
            onChange={(event) => { setSelected((current) => event.target.checked ? [...current, id] : current.filter((key) => key !== id)); }} />
          <span className="gate-row-main"><span className="gate-row-name">{name}{status && <Version version={status.version} />}</span>
            {longStatus && <span className="gate-row-note whitespace-normal!" role="status">{statusText}</span>}
            {error && <span className="gate-row-note" data-bad="" role="alert">{error}</span>}</span>
          {!longStatus && <span className="field-help shrink-0 text-right" role="status">{statusText}</span>}
        </label></li>;
      })}
    </ul>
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

  return <section aria-label="AI tool updates">
    <div className="frame-part"><h3>AI tools</h3>
      <span>{chosen.length > 0 ? <Button size="sm" variant="outline" className="text-foreground" onClick={updateSelected}>Update {chosen.length} selected</Button>
        : selectable.length > 1 && <Button size="sm" variant="ghost" onClick={() => setSelected(allSelected ? [] : selectable.map((item) => item.key))}>Select all</Button>}
        <Button size="sm" variant="ghost" disabled={checking} onClick={() => void checkTools()}>{checking ? 'Checking…' : 'Check'}</Button></span></div>
    {updates.length > 0 ? <ul className="gate-rows">
      {updates.map((item) => {
        const running = isToolJobActive(item.job);
        const isQueued = queued.some((entry) => entry.key === item.key);
        const newer = !!item.version && !!item.latest && item.latest !== item.version;
        const canSelect = !item.busy && !running && !isQueued && newer;
        const checked = selected.includes(item.key);
        const error = rowErrors[item.key] || item.job?.error;
        const phase = running && item.job ? toolProgress[item.job.phase] : isQueued ? 'Queued…' : '';
        const statusNote = phase || (item.busy ? 'Waiting for a running session' : item.skipped ? 'Skipped' : '');
        const location = `${item.serverName}${item.gatewayName ? ` · ${item.gatewayName}` : ''}`;
        return <li key={item.key} className="flex items-center gap-2" data-off={item.skipped ? '' : undefined}>
          <label className="gate-row w-auto! min-w-0 flex-1">
            <Checkbox aria-label={`${item.toolName} on ${item.serverName}`} disabled={!canSelect && !checked} checked={checked}
              onChange={(event) => { setSelected((current) => event.target.checked ? [...current, item.key] : current.filter((key) => key !== item.key)); }} />
            <span className="gate-row-main">
              <span className="gate-row-name">{item.toolName}{newer && <span className="ml-1.5 text-xs font-normal text-muted-foreground tabular-nums">v{item.version} → v{item.latest}</span>}</span>
              <span className="gate-row-note" title={location}>{location}</span>
              {statusNote && <span className="gate-row-note whitespace-normal!" role={phase ? 'status' : undefined}>{statusNote}</span>}
              {error && !phase && <span className="gate-row-note" data-bad="" role="alert">{error}</span>}
            </span>
          </label>
          {!phase && newer && (item.skipped ? <Button size="sm" variant="ghost" className="-mr-2 px-2 text-xs text-muted-foreground" onClick={() => clearSkippedToolUpdate(item.key)}>Restore</Button>
            : <Button size="sm" variant="ghost" className="-mr-2 px-2 text-xs text-muted-foreground" onClick={() => {
              setSelected((current) => current.filter((key) => key !== item.key));
              skipToolUpdate(item.key, item.latest);
            }}>Skip</Button>)}
        </li>;
      })}
    </ul> : <p className="field-help pb-2">All connected AI tools are up to date.</p>}
    {checkError && <p role="alert" className="frame-error text-xs">{checkError}</p>}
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
  const trouble = error || status?.error;
  return <Frame open={open} onClose={() => onOpenChange(false)} title="Update Gate" about="Installed versions and updates for Gate instances."
    onCloseAutoFocus={(event) => { if (!trigger.current && !focusMovedOn(event)) { event.preventDefault(); onFocusFallback(); } }}
    trigger={(hasBadge || busy || installed) && <Button ref={trigger} variant="ghost" size="icon-sm" className="relative" title={triggerTitle} aria-label="Update Gate" onClick={() => onOpenChange(true)}>
      <Download />
      {hasBadge && <span aria-hidden="true" className="update-dot" />}
    </Button>}>
      <section aria-label="This Gate update" className="gate-row">
        <div className="gate-row-main">
          <h3 className="gate-row-name">This Gate{status && <Version version={status.version} />}</h3>
          <p role="status" className="gate-row-note whitespace-normal!">{installed
            ? draftPending ? 'Update installed. Send or clear drafts to reload.' : 'Update installed.'
            : requested && readFailed ? 'Waiting for Gate to reconnect…'
            : readFailed ? 'Could not read update status.'
            : status === undefined ? 'Reading update status…'
            : status === null ? 'Start this instance with the installed gate command to update it here.'
            : message || (requested ? 'Starting update…' : available ? `Version ${available} is available`
              : status.latestVersion ? 'Up to date' : 'Not checked yet')}</p>
          {trouble && <p role="alert" className="gate-row-note" data-bad="">{trouble}</p>}
        </div>
        <div className="gate-row-actions">{installed ? <Button size="sm" className="h-7 text-xs pointer-coarse:h-9" disabled={draftPending} onClick={() => void reloadUpdatedPage()}>Reload page</Button>
          : status && <>
            <Button size="icon-sm" variant="ghost" aria-label="Check for updates" title="Check for updates" disabled={busy} onClick={() => void perform('check')}><RefreshCw /></Button>
            {available && <Button size="sm" className="h-7 text-xs pointer-coarse:h-9" disabled={busy} onClick={() => void perform('install')}>Update</Button>}
          </>}</div>
      </section>
      {!!gateways.length && <GatewayUpdates gateways={gateways} />}
      {(hasToolAccounts || toolUpdates.length > 0) && <ToolUpdatesSection updates={toolUpdates} />}
  </Frame>;
}
