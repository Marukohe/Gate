const RELOAD_KEY = 'gate-chunk-reload-at';
const RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_PATTERNS = [
  /is not a valid JavaScript MIME type/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Unable to preload CSS/i,
  /Loading chunk [\w-]+ failed/i,
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export function reloadForStaleChunk(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = (() => {
    try { return window.sessionStorage; } catch { return null; }
  })(),
  reload: () => void = () => window.location.reload(),
  now = Date.now(),
): boolean {
  try {
    const previous = Number(storage?.getItem(RELOAD_KEY) ?? 0);
    if (Number.isFinite(previous) && previous > 0 && now - previous < RELOAD_COOLDOWN_MS) return false;
    storage?.setItem(RELOAD_KEY, String(now));
  } catch {
    // Proceed even if sessionStorage is unavailable (e.g. private browsing restrictions).
  }
  reload();
  return true;
}
