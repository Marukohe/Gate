import { create } from 'zustand';
import { api, readSnapshot, type Snapshot } from '@/lib/api';
import type { GatewayStatus, MonitorServer } from '../../../server/src/types';

export const useMonitorStore = create<{
  servers: MonitorServer[] | null; gateways: GatewayStatus[]; error: string;
  simpleMode: boolean; savingSimpleMode: boolean;
  saveSimpleMode: (enabled: boolean) => Promise<void>;
  refresh: () => Promise<void>; reset: () => void;
}>((set, get) => {
  let pending: Promise<void> | undefined;
  let snapshot: Snapshot<{ servers: MonitorServer[]; gateways?: GatewayStatus[]; simpleMode?: boolean }> | undefined;
  return {
    servers: null, gateways: [], error: '', simpleMode: false, savingSimpleMode: false,
    saveSimpleMode: async (enabled) => {
      if (get().savingSimpleMode) return;
      set({ savingSimpleMode: true });
      try {
        const { simpleMode } = await api<{ simpleMode: boolean }>('/preferences/simple-mode', {
          method: 'PUT', body: JSON.stringify({ enabled }),
        });
        // Apply after any monitor read that could still contain the previous setting.
        await pending;
        snapshot = undefined;
        set({ simpleMode });
      } finally { set({ savingSimpleMode: false }); }
    },
    refresh: () => {
      if (pending) return pending;
      const request = readSnapshot('/monitor', snapshot)
        .then((next) => {
          if (pending !== request || (next === snapshot && !get().error)) return;
          snapshot = next;
          set({ servers: next.data.servers, gateways: next.data.gateways ?? [], simpleMode: next.data.simpleMode ?? false, error: '' });
        })
        .catch((error: Error) => { if (pending === request) set({ error: error.message }); })
        .finally(() => { if (pending === request) pending = undefined; });
      pending = request;
      return request;
    },
    reset: () => {
      pending = undefined;
      snapshot = undefined;
      set({ servers: null, gateways: [], error: '', simpleMode: false });
    },
  };
});
