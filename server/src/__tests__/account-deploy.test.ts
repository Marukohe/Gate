import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { standaloneArchive } from '../account/deploy.js';
import { version } from '../../../package.json';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('never downloads a release that cannot run as an account Gate', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'gate-archive-'));
  vi.stubEnv('GATE_STANDALONE_DIR', cache);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    // A source checkout without a local build for the target must not fall back to an older release.
    if (version.localeCompare('1.10.0', undefined, { numeric: true }) < 0) {
      await expect(standaloneArchive('test-target', cache)).rejects.toThrow('packaging/build.py dist/standalone --targets test-target');
      expect(fetch).not.toHaveBeenCalled();
    }
  } finally { rmSync(cache, { recursive: true, force: true }); }
});
