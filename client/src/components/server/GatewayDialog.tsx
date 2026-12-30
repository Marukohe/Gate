import { useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Frame } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import type { GatewayStatus } from '@shared/types';

export function GatewayDialog({ gateways, onClose, onSaved }: {
  gateways: GatewayStatus[]; onClose: () => void; onSaved: (removed?: string) => void;
}) {
  const [form, setForm] = useState<GatewayStatus | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const existing = form && form !== 'new' ? form : null;
  const route = existing ? `/gateways/${existing.id}` : '/gateways';

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true); setError('');
    try {
      await api(route, { method: existing ? 'PUT' : 'POST', body: JSON.stringify(body) });
      onSaved(); onClose();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!existing) return;
    setBusy(true); setError('');
    try {
      await api(route, { method: 'DELETE' });
      onSaved(existing.id);
      onClose();
    } finally { setBusy(false); }
  }

  return <Frame title={existing ? 'Edit Gate' : form ? 'Add Gate' : 'Gateways'} about="Other Gates shown in this panel." view={form ? 'form' : 'list'} error={error}
    size="sm" busy={busy} onClose={onClose}
    actions={!form && !!gateways.length && <Button size="sm" variant="ghost" onClick={() => setForm('new')}><Plus />Add</Button>}
    footer={form && <>
      {existing && <Button type="button" size="sm" variant="ghost" className="foot-start danger" onClick={() => setConfirmDisconnect(true)} disabled={busy}>Disconnect</Button>}
      <Button type="button" size="sm" variant="ghost" onClick={() => { setForm(null); setError(''); }} disabled={busy}><ChevronLeft />Back</Button>
      <Button size="sm" form="gateway-form" disabled={busy}>{busy ? 'Connecting…' : existing ? 'Save' : 'Connect'}</Button>
    </>}>
      {form ? <form id="gateway-form" onSubmit={save} key={existing?.id ?? 'new'}>
        <label className="form-field">Name<Input name="name" maxLength={80} placeholder="Office" defaultValue={existing?.name} required /></label>
        <label className="form-field">Address<Input name="url" type="url" placeholder="https://gate.example.com" defaultValue={existing?.url} required /></label>
        <label className="form-field">Access token<Input name="token" type="password" autoComplete="new-password" maxLength={512}
          placeholder={existing ? 'Leave blank to keep the saved token' : undefined} required={!existing} /></label>
      </form> : gateways.length ? <ul className="gate-rows">{gateways.map((gateway) => <li key={gateway.id}>
        <button type="button" className="gate-row" onClick={() => setForm(gateway)}>
          <span className="gate-dot" data-bad={gateway.error ? '' : undefined} aria-hidden="true" />
          <span className="gate-row-main"><span className="gate-row-name">{gateway.name}</span>
            <span className="gate-row-note" data-bad={gateway.error ? '' : undefined}>{gateway.error ?? gateway.url}</span></span>
          <ChevronRight />
        </button></li>)}</ul>
      : <div className="gate-none"><h3>No other Gates</h3>
        <p>Connect a Gate from another machine to see its servers and sessions here.</p>
        <Button size="sm" variant="outline" onClick={() => setForm('new')}><Plus />Add Gate</Button></div>}
      <ConfirmDialog open={confirmDisconnect && !!existing} title={existing ? `Disconnect ${existing.name}?` : 'Disconnect Gate?'}
        body="Its servers and sessions will no longer appear in this panel."
        confirmLabel="Disconnect" pendingLabel="Disconnecting…"
        staleReason={existing && !gateways.some((gateway) => gateway.id === existing.id) ? 'This Gate is no longer connected.' : undefined}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={remove} />
  </Frame>;
}
