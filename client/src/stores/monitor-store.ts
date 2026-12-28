import { create } from 'zustand';
import { api, post, readSnapshot, type Snapshot } from '@/lib/api';
import { readStoredKeys, toggleStoredKey } from './ui-store';
import type { GatewayStatus, MonitorServer } from '@shared/types';

const legacyPins = 'gate-pinned-sessions';
// The setting belongs to the Gate. Its last value starts a reload in the right mode, before the monitor answers.
const lastSimpleMode = 'gate-simple-mode';
const keepSimpleMode = (simpleMode: boolean) => { localStorage.setItem(lastSimpleMode, String(simpleMode)); return { simpleMode }; };
type Pins = { pinnedSessions: string[] };
type Monitor = { servers: MonitorServer[]; gateways?: GatewayStatus[]; simpleMode?: boolean; pinnedSessions?: string[] };

export const useMonitorStore = create<{
  servers: MonitorServer[] | null; gateways: GatewayStatus[]; error: string;
  simpleMode: boolean; savingSimpleMode: boolean;
  saveSimpleMode: (enabled: boolean) => Promise<void>;
  pinnedSessions: string[]; savingPins: boolean; pinError: string;
  toggleSessionPin: (key: string) => Promise<void>;
  refresh: () => Promise<void>; reset: () => void;
}>((set, get) => {
  let pending: Promise<void> | undefined;
  let snapshot: Snapshot<Monitor> | undefined;
  let sharedPins = false;
  let pinRevision = 0;
  return {
    servers: null, gateways: [], error: '', simpleMode: localStorage.getItem(lastSimpleMode) === 'true', savingSimpleMode: false,
    pinnedSessions: [], savingPins: false, pinError: '',
    toggleSessionPin: async (key) => {
      const { servers, pinnedSessions, savingPins } = get();
      if (!servers || savingPins) return;
      if (!sharedPins) {
        // An older Gate may still serve a cached client during an upgrade.
        set({ pinnedSessions: toggleStoredKey(legacyPins, pinnedSessions, key) });
        return;
      }
      const pinned = !pinnedSessions.includes(key);
      const revision = ++pinRevision;
      set({ savingPins: true, pinError: '', pinnedSessions: pinned ? [key, ...pinnedSessions] : pinnedSessions.filter(item => item !== key) });
      try {
        const saved = await api<Pins>('/preferences/pins', { method: 'PUT', body: JSON.stringify({ key, pinned }) });
        if (pinRevision === revision) set({ pinnedSessions: saved.pinnedSessions });
      } catch (error) {
        if (pinRevision === revision) {
          set({ pinnedSessions });
          window.alert(`Could not save pinned sessions. ${(error as Error).message}`);
        }
      } finally {
        if (pinRevision === revision) {
          pinRevision++;
          snapshot = undefined;
          set({ savingPins: false });
        }
      }
    },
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
        set(keepSimpleMode(simpleMode));
      } finally { set({ savingSimpleMode: false }); }
    },
    refresh: () => {
      if (pending) return pending;
      const revision = pinRevision;
      const request = readSnapshot('/monitor', snapshot)
        .then(async (next) => {
          if (pending !== request || (next === snapshot && !get().error)) return;
          const { servers, gateways, simpleMode, pinnedSessions } = next.data;
          sharedPins = pinnedSessions !== undefined;
          let pins = pinnedSessions;
          let pinError = '';
          const keys = readStoredKeys(legacyPins);
          if (sharedPins && keys.length && revision === pinRevision && !get().savingPins) {
            try {
              pins = (await post<Pins>('/preferences/pins/import', { keys })).pinnedSessions;
              if (pending === request && JSON.stringify(readStoredKeys(legacyPins)) === JSON.stringify(keys)) {
                localStorage.removeItem(legacyPins);
              }
            } catch {
              pinError = 'Could not sync browser pins. Retrying…';
            }
          }
          if (pending !== request) return;
          // A poll started before a pin write must not undo it or cache stale pins.
          const applyPins = revision === pinRevision && !get().savingPins;
          snapshot = applyPins && !(sharedPins && keys.length) ? next : undefined;
          set({ servers, gateways: gateways ?? [], ...keepSimpleMode(simpleMode ?? false), error: '',
            ...(applyPins ? { pinnedSessions: pins ?? keys, pinError } : {}) });
        })
        .catch((error: Error) => { if (pending === request) set({ error: error.message }); })
        .finally(() => { if (pending === request) pending = undefined; });
      pending = request;
      return request;
    },
    reset: () => {
      pending = undefined;
      snapshot = undefined;
      pinRevision++;
      sharedPins = false;
      set({ servers: null, gateways: [], error: '', pinnedSessions: [], savingPins: false, pinError: '' });
    },
  };
});
