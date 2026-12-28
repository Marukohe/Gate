import { create } from 'zustand';
import { clampSidebarWidth, sidebarLimits, type SidebarWidths } from '@/lib/sidebar-widths';

// Accessing localStorage itself can throw before the session has even mounted.
export function readPreference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

type Theme = 'system' | 'light' | 'dark';
const stored = readPreference('gate-dark-mode');
const initialTheme: Theme = stored === 'true' ? 'dark' : stored === 'false' ? 'light' : 'system';
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const isDark = (theme: Theme) => theme === 'system' ? systemTheme.matches : theme === 'dark';

export function watchSystemTheme() {
  const sync = () => {
    if (useUIStore.getState().theme === 'system') useUIStore.setState({ darkMode: systemTheme.matches });
  };
  systemTheme.addEventListener('change', sync);
  sync();
  return () => systemTheme.removeEventListener('change', sync);
}

function readSidebarWidths(): SidebarWidths {
  try {
    const widths = JSON.parse(localStorage.getItem('gate-sidebar-widths') ?? '{}');
    return { sessions: clampSidebarWidth('sessions', widths?.sessions), files: clampSidebarWidth('files', widths?.files) };
  } catch {
    return { sessions: sidebarLimits.sessions.default, files: sidebarLimits.files.default };
  }
}
// Visible pinned shortcuts: whole rows only, so the last row is never clipped.
export const pinnedRowLimits = { min: 2, max: 20, default: 5 };
export const clampPinnedRows = (rows: unknown) => typeof rows === 'number' && Number.isFinite(rows)
  ? Math.max(pinnedRowLimits.min, Math.min(pinnedRowLimits.max, Math.round(rows))) : pinnedRowLimits.default;
export function readStoredKeys(storageKey: string): string[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : [];
  } catch {
    return [];
  }
}
function readStoredMap(storageKey: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}
export function toggleStoredKey(storageKey: string, keys: string[], key: string) {
  const next = keys.includes(key) ? keys.filter((value) => value !== key) : [key, ...keys];
  localStorage.setItem(storageKey, JSON.stringify(next));
  return next;
}
export const useUIStore = create<{
  theme: Theme; darkMode: boolean; setTheme: (theme: Theme) => void;
  sidebarOpen: boolean; setSidebarOpen: (open: boolean) => void;
  collapsedServers: string[]; toggleServerCollapsed: (serverKey: string) => void;
  setCollapsedServers: (keys: string[]) => void;
  selectedServerKey: string | null; setSelectedServerKey: (serverKey: string | null) => void;
  fileWrap: boolean; toggleFileWrap: () => void;
  sidebarWidths: SidebarWidths; setSidebarWidths: (widths: SidebarWidths) => void;
  saveSidebarWidths: () => void;
  pinnedRows: number; setPinnedRows: (rows: number) => void; savePinnedRows: () => void;
  desktopNotifications: boolean; setDesktopNotifications: (enabled: boolean) => void;
  notificationSound: boolean; setNotificationSound: (enabled: boolean) => void;
  skippedToolUpdates: Record<string, string>;
  skipToolUpdate: (key: string, version: string) => void;
  clearSkippedToolUpdate: (key: string) => void;
}>((set, get) => ({
  skippedToolUpdates: readStoredMap('gate-skipped-tool-updates'),
  skipToolUpdate: (key, version) => set((state) => {
    const next = { ...state.skippedToolUpdates, [key]: version };
    localStorage.setItem('gate-skipped-tool-updates', JSON.stringify(next));
    return { skippedToolUpdates: next };
  }),
  clearSkippedToolUpdate: (key) => set((state) => {
    if (!(key in state.skippedToolUpdates)) return state;
    const next = { ...state.skippedToolUpdates };
    delete next[key];
    localStorage.setItem('gate-skipped-tool-updates', JSON.stringify(next));
    return { skippedToolUpdates: next };
  }),
  pinnedRows: clampPinnedRows(Number(readPreference('gate-pinned-rows') ?? pinnedRowLimits.default)),
  setPinnedRows: (rows) => set({ pinnedRows: clampPinnedRows(rows) }),
  savePinnedRows: () => localStorage.setItem('gate-pinned-rows', String(get().pinnedRows)),
  desktopNotifications: readPreference('gate-desktop-notifications') === 'true',
  setDesktopNotifications: (desktopNotifications) => {
    localStorage.setItem('gate-desktop-notifications', String(desktopNotifications));
    set({ desktopNotifications });
  },
  notificationSound: readPreference('gate-notification-sound') === 'true',
  setNotificationSound: (notificationSound) => {
    localStorage.setItem('gate-notification-sound', String(notificationSound));
    set({ notificationSound });
  },
  sidebarWidths: readSidebarWidths(),
  setSidebarWidths: (widths) => set({ sidebarWidths: widths }),
  saveSidebarWidths: () => localStorage.setItem('gate-sidebar-widths', JSON.stringify(get().sidebarWidths)),
  fileWrap: readPreference('gate-file-wrap') === 'true',
  toggleFileWrap: () => set((state) => {
    const fileWrap = !state.fileWrap;
    localStorage.setItem('gate-file-wrap', String(fileWrap));
    return { fileWrap };
  }),
  sidebarOpen: readPreference('gate-sidebar-open') !== 'false',
  setSidebarOpen: (sidebarOpen) => {
    localStorage.setItem('gate-sidebar-open', String(sidebarOpen));
    set({ sidebarOpen });
  },
  collapsedServers: readStoredKeys('gate-collapsed-servers'),
  toggleServerCollapsed: (key) => set(({ collapsedServers }) => ({
    collapsedServers: toggleStoredKey('gate-collapsed-servers', collapsedServers, key),
  })),
  setCollapsedServers: (keys) => {
    const next = [...new Set(keys)];
    localStorage.setItem('gate-collapsed-servers', JSON.stringify(next));
    set({ collapsedServers: next });
  },
  selectedServerKey: null,
  setSelectedServerKey: (selectedServerKey) => set({ selectedServerKey }),
  theme: initialTheme,
  darkMode: isDark(initialTheme),
  setTheme: (theme) => {
    if (theme === 'system') localStorage.removeItem('gate-dark-mode');
    else localStorage.setItem('gate-dark-mode', String(theme === 'dark'));
    set({ theme, darkMode: isDark(theme) });
  },
}));
