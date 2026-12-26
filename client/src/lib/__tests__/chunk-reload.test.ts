import { describe, expect, it, vi } from 'vitest';
import { isChunkLoadError, reloadForStaleChunk } from '../chunk-reload';

describe('chunk reload recovery', () => {
  it('recognizes stale module chunk errors across browsers', () => {
    expect(isChunkLoadError(new TypeError("'text/html' is not a valid JavaScript MIME type for module script 'http://host/assets/NewConversation-abc.js'."))).toBe(true);
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://host/assets/GitPanel-abc.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Normal application error'))).toBe(false);
  });

  it('reloads once and prevents an immediate reload loop', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    };
    const reload = vi.fn();
    expect(reloadForStaleChunk(storage, reload, 1000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForStaleChunk(storage, reload, 5000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForStaleChunk(storage, reload, 20_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
