import { create } from 'zustand';
import { api } from '@/lib/api';
import type { GatewayStatus, MonitorServer } from '../../../server/src/types';

export const useMonitorStore = create<{
  servers: MonitorServer[] | null; gateways: GatewayStatus[]; error: string;
  refresh: () => Promise<void>; reset: () => void;
}>((set) => {
  let pending: Promise<void> | undefined;
  return {
    servers: null, gateways: [], error: '',
    refresh: () => {
      if (pending) return pending;
      const request = api<{ servers: MonitorServer[]; gateways?: GatewayStatus[] }>('/monitor')
        .then((result) => {
          if (pending === request) set({ servers: result.servers, gateways: result.gateways ?? [], error: '' });
        })
        .catch((error: Error) => { if (pending === request) set({ error: error.message }); })
        .finally(() => { if (pending === request) pending = undefined; });
      pending = request;
      return request;
    },
    reset: () => {
      pending = undefined;
      set({ servers: null, gateways: [], error: '' });
    },
  };
});
