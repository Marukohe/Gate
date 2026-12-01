import { create } from 'zustand';
import { readSnapshot, type Snapshot } from '@/lib/api';
import type { GatewayStatus, MonitorServer } from '../../../server/src/types';

export const useMonitorStore = create<{
  servers: MonitorServer[] | null; gateways: GatewayStatus[]; error: string;
  refresh: () => Promise<void>; reset: () => void;
}>((set, get) => {
  let pending: Promise<void> | undefined;
  let snapshot: Snapshot<{ servers: MonitorServer[]; gateways?: GatewayStatus[] }> | undefined;
  return {
    servers: null, gateways: [], error: '',
    refresh: () => {
      if (pending) return pending;
      const request = readSnapshot('/monitor', snapshot)
        .then((next) => {
          if (pending !== request || (next === snapshot && !get().error)) return;
          snapshot = next;
          set({ servers: next.data.servers, gateways: next.data.gateways ?? [], error: '' });
        })
        .catch((error: Error) => { if (pending === request) set({ error: error.message }); })
        .finally(() => { if (pending === request) pending = undefined; });
      pending = request;
      return request;
    },
    reset: () => {
      pending = undefined;
      snapshot = undefined;
      set({ servers: null, gateways: [], error: '' });
    },
  };
});
