import { create } from 'zustand';
import { api, post, readSnapshot, type Snapshot } from '@/lib/api';
import { readPreference, readStoredKeys, toggleStoredKey } from './ui-store';
import type { GatewayStatus, MonitorServer } from '@shared/types';

const legacyPins = 'gate-pinned-sessions';
// The Gate owns this preference. Distinguish an actual saved choice from the
// safe fallback so a session can open immediately when it already has a hint.
const modeWait = 1200;
const lastMode = 'gate-simple-mode';
const rememberMode = (simpleMode: boolean) => { try { localStorage.setItem(lastMode, String(simpleMode)); } catch { /* Only a hint. */ } };
// A read that never ends would also hold up every later one.
const readLimit = 15_000;
type Pins = { pinnedSessions: string[] };
type Monitor = { servers: MonitorServer[]; gateways?: GatewayStatus[]; simpleMode?: boolean; pinnedSessions?: string[]; teamSessions?: boolean };

export const useMonitorStore = create<{
  servers: MonitorServer[] | null; gateways: GatewayStatus[]; error: string;
  // The Gate marks team sessions with `teamId`. An older one does not say so, and its sessions stay listed.
  marksTeamSessions: boolean;
  // `modeReady` turns true when the Gate has told the mode, or when a conversation should no longer wait for that.
  simpleMode: boolean; modeReady: boolean; hasRememberedMode: boolean; savingSimpleMode: boolean;
  saveSimpleMode: (enabled: boolean) => Promise<void>;
  pinnedSessions: string[]; savingPins: boolean; pinError: string;
  clearPinError: () => void;
  // Without `pinned` the current state is reversed. A menu passes what its label says, which may already be the case.
  toggleSessionPin: (key: string, pinned?: boolean) => Promise<void>;
  refresh: () => Promise<void>; reset: () => void;
}>((set, get) => {
  let pending: Promise<void> | undefined;
  let snapshot: Snapshot<Monitor> | undefined;
  let sharedPins = false;
  let pinRevision = 0;
  let pinSaveError = false;
  const initialMode = readPreference(lastMode);
  let modeKnown = false;
  let modeTimer: ReturnType<typeof setTimeout> | undefined;
  const learnMode = (simpleMode: boolean) => {
    modeKnown = true;
    clearTimeout(modeTimer);
    rememberMode(simpleMode);
    return { simpleMode, modeReady: true };
  };
  return {
    servers: null, gateways: [], error: '', marksTeamSessions: false, simpleMode: initialMode !== 'false', modeReady: false,
    hasRememberedMode: initialMode === 'true' || initialMode === 'false', savingSimpleMode: false,
    pinnedSessions: [], savingPins: false, pinError: '',
    clearPinError: () => { pinSaveError = false; set({ pinError: '' }); },
    toggleSessionPin: async (key, pinned = !get().pinnedSessions.includes(key)) => {
      const { servers, pinnedSessions, savingPins } = get();
      if (!servers || savingPins || pinnedSessions.includes(key) === pinned) return;
      if (!sharedPins) {
        // An older Gate may still serve a cached client during an upgrade.
        set({ pinnedSessions: toggleStoredKey(legacyPins, pinnedSessions, key) });
        return;
      }
      const revision = ++pinRevision;
      pinSaveError = false;
      set({ savingPins: true, pinError: '', pinnedSessions: pinned ? [key, ...pinnedSessions] : pinnedSessions.filter(item => item !== key) });
      try {
        const saved = await api<Pins>('/preferences/pins', { method: 'PUT', body: JSON.stringify({ key, pinned }) });
        if (pinRevision === revision) set({ pinnedSessions: saved.pinnedSessions });
      } catch (error) {
        if (pinRevision === revision) {
          pinSaveError = true;
          set({ pinnedSessions, pinError: `Could not save pinned sessions. ${(error as Error).message}` });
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
        set(learnMode(simpleMode));
      } finally { set({ savingSimpleMode: false }); }
    },
    refresh: () => {
      if (pending) return pending;
      const revision = pinRevision;
      if (!get().modeReady) modeTimer ??= setTimeout(() => set({ modeReady: true }), modeWait);
      const request = readSnapshot('/monitor', snapshot, AbortSignal.timeout(readLimit))
        .then(async (next) => {
          if (pending !== request || (next === snapshot && !get().error)) return;
          const { servers, gateways, simpleMode, pinnedSessions, teamSessions } = next.data;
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
          set({ servers, gateways: gateways ?? [], marksTeamSessions: teamSessions === true, ...learnMode(simpleMode ?? false), error: '',
            ...(applyPins ? { pinnedSessions: pins ?? keys, ...(pinError ? { pinError } : !pinSaveError ? { pinError: '' } : {}) } : {}) });
        })
        .catch((error: Error) => { if (pending === request) set({ error: error.name === 'TimeoutError' ? 'Gate did not answer in time.' : error.message, modeReady: true }); })
        .finally(() => { if (pending === request) pending = undefined; });
      pending = request;
      return request;
    },
    reset: () => {
      pending = undefined;
      snapshot = undefined;
      pinRevision++;
      sharedPins = false;
      pinSaveError = false;
      clearTimeout(modeTimer);
      modeTimer = undefined;
      set({ servers: null, gateways: [], error: '', marksTeamSessions: false, modeReady: modeKnown, pinnedSessions: [], savingPins: false, pinError: '' });
    },
  };
});
