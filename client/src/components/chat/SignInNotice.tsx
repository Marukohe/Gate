import { useContext, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SignInContext } from './sign-in-context';

/** A turn that did not start because nobody is signed in to the tool. The raw error stays behind Details. */
export function SignInNotice({ id, text }: { id?: string; text: string }) {
  const state = useContext(SignInContext);
  const [details, setDetails] = useState(false);
  const current = !id || state?.current === id;
  const done = current && state?.signedIn;
  const tool = state?.toolName ?? 'The tool';
  return <div data-message-id={id} role={id ? undefined : 'alert'} className="sign-fail">
    <p role="status">{done ? `${tool} is signed in. Send your message again.` : `${tool} is not signed in${state ? ` on ${state.serverName}` : ''}, so it did not start.`}</p>
    {!done && <div>
      {current && state?.open && <Button type="button" size="sm" variant="outline" disabled={state.checking} onClick={state.open}>{state.checking ? 'Checking…' : 'Sign in'}</Button>}
      <Button type="button" size="sm" variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'Details'}</Button>
    </div>}
    {!done && details && <pre>{text.replace(/^Turn failed: /, '')}</pre>}
  </div>;
}
