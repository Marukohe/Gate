import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { api, post } from '@/lib/api';
import { useSessionViewStore } from '@/stores/session-view-store';
import type { GateUpdateStatus } from '../../../../server/src/types';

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

const progress = {
  checking: 'Checking GitHub for updates…',
  installing: 'Installing the new version…',
  waiting: 'Waiting for active terminals and Antigravity turns to finish.',
  restarting: 'Restarting Gate. The page will reconnect automatically.',
};

export function GateUpdate() {
  const [status, setStatus] = useState<GateUpdateStatus | null>(null);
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
        if (requested && next?.version && next.version !== requested) {
          setRequested(null);
          setInstalled(next.version);
          if (!unsentWork(useSessionViewStore.getState())) void reloadUpdatedPage();
          return;
        }
        if (requested && next?.phase === 'failed') setRequested(null);
      } catch { /* The connection can close briefly during restart. */ }
      if (!controller.signal.aborted && (open || requested)) timer = setTimeout(() => void read(), 1_000);
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, requested]);

  async function perform(action: 'check' | 'install') {
    if (!status || sending || requested) return;
    setSending(true);
    setError('');
    try {
      await post('/update', { action });
      if (action === 'install') setRequested(status.version);
    } catch (error) { setError((error as Error).message); }
    finally { setSending(false); }
  }

  if (!status) return null;
  const phase = status.phase;
  const message = phase in progress ? progress[phase as keyof typeof progress] : null;
  const available = status.latestVersion && status.latestVersion.localeCompare(status.version, 'en', { numeric: true }) > 0;
  const busy = !!message || !!requested || sending;
  return <Dialog open={open} onOpenChange={(next) => {
    setOpen(next);
    if (next && !busy && !installed) void perform('check');
  }}>
    <DialogTrigger asChild>
      <Button variant="ghost" size="icon-sm" title="Update Gate" aria-label="Update Gate"><Download /></Button>
    </DialogTrigger>
    <DialogContent className="grid-cols-1">
      <DialogHeader className="pr-4">
        <DialogTitle>Update Gate</DialogTitle>
        <DialogDescription>Current version {status.version}</DialogDescription>
      </DialogHeader>
      {(error || status.error) && <p role="alert" className="break-words text-sm text-destructive">{error || status.error}</p>}
      <p role="status" className="text-sm text-muted-foreground">{installed
        ? draftPending ? `Version ${installed} is ready. Reload after sending or clearing your drafts.` : `Version ${installed} is ready.`
        : message || (requested ? 'Starting update…' : available ? `Version ${status.latestVersion} is available.`
          : status.latestVersion ? 'Gate is up to date.' : 'Check for a new release.')}</p>
      <div className="flex justify-end gap-2">
        {installed ? <Button disabled={draftPending} onClick={() => void reloadUpdatedPage()}>Reload page</Button> : <>
          <Button variant="outline" disabled={busy} onClick={() => void perform('check')}>Check again</Button>
          {available && <Button disabled={busy} onClick={() => void perform('install')}>Install update</Button>}
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
