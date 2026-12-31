import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { loginAccount, readLogins } from '@/lib/sign-in';
import type { ToolStatus } from '@shared/types';
import { toolName } from '@/lib/server-groups';
import { useMonitorStore } from '@/stores/monitor-store';
import { useServerStore } from '@/stores/server-store';

const ToolLogin = lazy(() => import('@/components/server/ToolLogin').then((m) => ({ default: m.ToolLogin })));

/**
 * Signs in to the tool of one connection. `open` is missing when its account cannot offer that. After the window closes,
 * `onChecked` receives the tool's state, or nothing when it is unknown.
 */
export function useToolLogin(serverId: string, onChecked: (status?: ToolStatus) => void): { open?: () => void; checking: boolean; dialog: ReactNode } {
  const servers = useMonitorStore((state) => state.servers);
  const owner = useServerStore((state) => state.servers.find((server) => server.id === serverId)?.sshAccountId);
  const connection = servers?.find((server) => server.id === serverId);
  const account = servers ? loginAccount(connection, servers, owner) : undefined;
  const [shown, setShown] = useState(false);
  const [checking, setChecking] = useState(false);
  const check = useRef<AbortController | null>(null);
  useEffect(() => () => check.current?.abort(), []);
  const open = useCallback(() => { check.current?.abort(); setChecking(false); setShown(true); }, []);
  const tool = connection?.tool;
  const done = () => {
    setShown(false);
    if (!account || !tool) return;
    check.current?.abort();
    const controller = check.current = new AbortController();
    setChecking(true);
    void readLogins(account.id, controller.signal).catch(() => []).then((tools) => {
      if (controller.signal.aborted) return;
      setChecking(false);
      onChecked(tools.find((item) => item.id === tool));
      void useMonitorStore.getState().refresh();
    });
  };
  return {
    open: account && account.state === 'connected' ? open : undefined, checking,
    dialog: shown && account && connection && tool
      ? <Suspense fallback={null}><ToolLogin account={account} tool={{ id: tool, name: toolName(connection) }} onDone={done} /></Suspense> : null,
  };
}
