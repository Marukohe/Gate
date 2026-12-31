import { lazy, Suspense, useMemo } from 'react';
import { Frame } from '@/components/ui/frame';
import { endpointLabel } from '@/lib/server-groups';
import type { MonitorServer } from '@shared/types';

const TerminalPane = lazy(() => import('@/components/terminal/TerminalPane'));

/** The tool's own sign-in, running on the machine of the account. */
export function LoginTerminal({ accountId, tool, onClose, onExit }: {
  accountId: string; tool: { id: string; name: string; hint?: string }; onClose: () => void; onExit: () => void;
}) {
  const target = useMemo(() => ({ key: accountId + ':' + tool.id, serverId: accountId, threadId: 'login:' + tool.id, cwd: tool.name }), [accountId, tool.id, tool.name]);
  return <>
    {tool.hint && <p className="field-help py-2">{tool.hint}</p>}
    <div className="my-2 flex h-[min(55dvh,28rem)] min-w-0 overflow-hidden rounded-md border">
      <Suspense fallback={<p role="status">Opening terminal…</p>}>
        <TerminalPane open target={target} onEnd={onClose} onHide={onClose} onExit={onExit} />
      </Suspense>
    </div>
  </>;
}

/** The sign-in window on its own. Its end does not say whether the sign-in worked, so the caller checks after `onDone`. */
export function ToolLogin({ account, tool, onDone }: {
  account: MonitorServer; tool: { id: string; name: string; hint?: string }; onDone: () => void;
}) {
  const where = endpointLabel(account.username, account.host, account.port);
  return <Frame title={`Sign in to ${tool.name}`} note={where} about={[where, account.gatewayName].filter(Boolean).join(' · ')} size="lg" onClose={onDone}>
    <LoginTerminal accountId={account.id} tool={tool} onClose={onDone} onExit={onDone} />
  </Frame>;
}
