import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localStandaloneRoot, standaloneArchive } from '../account/deploy.js';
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

it('downloads and verifies release builds, and falls back to builds placed in the cache when offline', async () => {
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:http');
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const archive = Buffer.from('fake build');
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const server = createServer((req, res) => {
    if (req.url === '/gate-bun-test-target.json') res.end(JSON.stringify({ version, sha256 }));
    else if (req.url === '/gate-bun-test-target.tar.gz') res.end(archive);
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const cache = mkdtempSync(join(tmpdir(), 'gate-archive-'));
  vi.stubEnv('GATE_STANDALONE_DIR', cache);
  try {
    vi.stubEnv('GATE_RELEASE_BASE', `http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const downloaded = await standaloneArchive('test-target', cache);
    expect(downloaded.sha256).toBe(sha256);
    expect(readFileSync(downloaded.file)).toEqual(archive);
    await expect(standaloneArchive('missing-target', cache)).rejects.toThrow('has no missing-target build');
    // Without network access the verified cached build is reused; nothing cached gives actionable guidance.
    vi.stubEnv('GATE_RELEASE_BASE', 'http://127.0.0.1:1');
    expect((await standaloneArchive('test-target', cache)).sha256).toBe(sha256);
    await expect(standaloneArchive('other-target', cache)).rejects.toThrow(/HTTPS_PROXY, or place gate-bun-other-target\.tar\.gz and gate-bun-other-target\.json/);
    mkdirSync(join(cache, version), { recursive: true });
    writeFileSync(join(cache, version, 'gate-bun-other-target.json'), JSON.stringify({ sha256 }));
    writeFileSync(join(cache, version, 'gate-bun-other-target.tar.gz'), 'tampered');
    await expect(standaloneArchive('other-target', cache)).rejects.toThrow('Could not download');
    // Stale local dist/standalone builds from an older version must not override the current release.
    writeFileSync(join(cache, 'gate-bun-test-target.json'), JSON.stringify({ version: '1.0.0', sha256: '0'.repeat(64) }));
    writeFileSync(join(cache, 'gate-bun-test-target.tar.gz'), 'stale-build');
    expect((await standaloneArchive('test-target', cache)).sha256).toBe(sha256);
  } finally { server.close(); rmSync(cache, { recursive: true, force: true }); }
});

it('reuses a matching local standalone installation without any network download', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-standalone-local-'));
  const cache = join(dir, 'cache');
  const installDir = join(dir, 'install');
  mkdirSync(join(installDir, 'server', 'dist'), { recursive: true });
  writeFileSync(join(installDir, 'standalone.json'), JSON.stringify({ asset: 'gate-bun-test-target', version }));
  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(installDir, 'runtime'), '#!/bin/sh\necho 1.4.5\n', { mode: 0o755 });
  writeFileSync(join(installDir, 'server', 'dist', 'index.js'), '// server');
  vi.stubEnv('GATE_STANDALONE_DIR', join(dir, 'empty'));
  vi.stubEnv('GATE_RELEASE_BASE', 'http://127.0.0.1:1');
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  try {
    expect(await localStandaloneRoot('test-target', installDir)).toBe(installDir);
    expect(await localStandaloneRoot('other-target', installDir)).toBeUndefined();
    const first = await standaloneArchive('test-target', cache, { installDir });
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    // Second call reuses the cached archive directly.
    const second = await standaloneArchive('test-target', cache, { installDir });
    expect(second).toEqual(first);
    expect(fetchSpy).not.toHaveBeenCalled();
    // Mismatched version in standalone.json is ignored.
    writeFileSync(join(installDir, 'standalone.json'), JSON.stringify({ asset: 'gate-bun-test-target', version: '0.0.1' }));
    expect(await localStandaloneRoot('test-target', installDir)).toBeUndefined();
    expect(readFileSync(first.file).length).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
