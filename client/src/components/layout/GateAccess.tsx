import { useEffect, useLayoutEffect, useState, type FormEvent } from 'react';
import { GateMark } from '@/components/GateMark';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { api, signIn, signInEvent } from '@/lib/api';
import { onLinkToken, takeLinkToken } from '@/lib/sign-in-link';
import { useMonitorStore } from '@/stores/monitor-store';
import { useUIStore, watchSystemTheme } from '@/stores/ui-store';
import App from '@/App';

export function GateAccess() {
  const [state, setState] = useState<'checking' | 'locked' | 'open' | 'expired'>('checking');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dark = useUIStore((s) => s.darkMode);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.getElementById('root')!;
    const fit = () => {
      // During pinch zoom the browser owns panning. Keep the app at its unzoomed size.
      if (viewport.scale !== 1 || viewport.height <= 0) return;
      root.style.setProperty('--viewport-height', `${viewport.height}px`);
      root.style.setProperty('--viewport-top', `${viewport.offsetTop}px`);
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      root.style.removeProperty('--viewport-height');
      root.style.removeProperty('--viewport-top');
    };
  }, []);
  useLayoutEffect(watchSystemTheme, []);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#171717' : '#ffffff');
  }, [dark]);
  useEffect(() => {
    const controller = new AbortController();
    const lock = () => setState((current) => current === 'open' ? 'expired' : current);
    window.addEventListener(signInEvent, lock);
    // A sign-in link opens Gate directly. A browser that is already signed in goes in with any link.
    const enter = async () => {
      try {
        let { authenticated } = await api<{ authenticated: boolean }>('/auth', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const token = takeLinkToken();
        if (!authenticated && token) {
          setError('');
          // An open page stays in place while the link signs it in again.
          setState((current) => current === 'locked' ? 'checking' : current);
          try {
            await signIn(token);
            authenticated = true;
          } catch (failure) {
            // Only Gate's own answer is worth repeating. The browser reports a lost connection in its own words.
            if (failure instanceof TypeError) throw failure;
            setError((failure as Error).message);
          }
          if (controller.signal.aborted) return;
          if (authenticated) useMonitorStore.getState().reset();
        }
        setState((current) => authenticated ? 'open' : current === 'open' || current === 'expired' ? 'expired' : 'locked');
      } catch {
        if (controller.signal.aborted) return;
        takeLinkToken();
        setError('Could not reach Gate.');
        // An open page keeps trying on its own.
        setState((current) => current === 'checking' ? 'locked' : current);
      }
    };
    void enter();
    const unsubscribe = onLinkToken(() => void enter());
    return () => { controller.abort(); unsubscribe(); window.removeEventListener(signInEvent, lock); };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const token = new FormData(event.currentTarget).get('token');
    setError(''); setBusy(true);
    try {
      await signIn(token);
      useMonitorStore.getState().reset();
      setState('open');
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  if (state === 'open') return <App onSignOut={async () => {
    await api('/auth', { method: 'DELETE' });
    location.reload();
  }} />;
  const tokenField = <>
    <label className="form-field">Access token
      <Input name="token" type="password" autoComplete="current-password" maxLength={512} required autoFocus />
    </label>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button className="h-9 w-full pointer-coarse:h-11" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
  </>;
  if (state === 'expired') return <Dialog open>
    <DialogContent showCloseButton={false} className="gate-expired max-h-[90dvh] overflow-y-auto"
      onEscapeKeyDown={(event) => event.preventDefault()} onInteractOutside={(event) => event.preventDefault()}>
      <DialogHeader>
        <DialogTitle>Sign in again</DialogTitle>
        <DialogDescription>Enter this Gate’s access token to resume updates.</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="space-y-4">{tokenField}</form>
    </DialogContent>
  </Dialog>;
  return <main className="grid h-full place-items-center p-6">
    {state === 'checking' ? <p role="status" className="text-sm text-muted-foreground">Connecting to Gate…</p>
      : <form onSubmit={submit} className="gate-login">
        <div className="gate-brand"><GateMark variant="full" /><h1>Sign in to Gate</h1></div>
        {tokenField}
      </form>}
  </main>;
}
