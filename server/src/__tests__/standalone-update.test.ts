import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error bin/standalone.js is plain ESM without TypeScript declarations
import { downloadFile, downloadText, hasProxyEnv, resolveProxyEnv, stableRuntimePath, syncStableRuntime } from '../../../bin/standalone.js';

it('detects proxy settings and resolves them from the user shell when process.env has none', async () => {
  expect(hasProxyEnv({})).toBe(false);
  expect(hasProxyEnv({ NO_PROXY: 'localhost' })).toBe(false);
  expect(hasProxyEnv({ ALL_PROXY: 'socks5://127.0.0.1:7890' })).toBe(true);

  const dir = mkdtempSync(join(tmpdir(), 'gate-proxy-shell-'));
  try {
    const fakeShell = join(dir, 'fake-shell.sh');
    writeFileSync(fakeShell, [
      '#!/bin/sh',
      'export https_proxy="http://127.0.0.1:7890"',
      'export ALL_PROXY="socks5://127.0.0.1:7891"',
      'eval "$2"',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeShell, 0o755);

    const resolved = await resolveProxyEnv({ SHELL: fakeShell, PATH: process.env.PATH });
    expect(resolved).toEqual({
      https_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
    });

    // When process.env already has a proxy, do not spawn a shell.
    expect(await resolveProxyEnv({ SHELL: '/nonexistent/shell', HTTPS_PROXY: 'http://proxy:8080' })).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('downloads files over HTTP, routes proxied downloads through curl, redacts credentials, and preserves abort reasons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-standalone-dl-'));
  const server = createServer((req, res) => {
    if (req.url === '/release.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '1.10.5' }));
      return;
    }
    if (req.url === '/archive.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('archive-payload');
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Direct fetch path (no proxy env).
    const directOut = join(dir, 'direct.tar.gz');
    await downloadFile(`${base}/archive.tar.gz`, directOut, undefined, { env: { PATH: process.env.PATH }, proxyEnv: {} });
    expect(readFileSync(directOut, 'utf8')).toBe('archive-payload');

    const text = await downloadText(`${base}/release.json`, 5_000, { env: { PATH: process.env.PATH }, proxyEnv: {} });
    expect(text.status).toBe(200);
    expect(JSON.parse(text.body)).toEqual({ version: '1.10.5' });

    // Proxied path prefers curl with resolved proxy env.
    const fakeBin = join(dir, 'bin');
    const fakeCurl = join(fakeBin, 'curl');
    const envCapture = join(dir, 'curl-env.txt');
    const proxyOut = join(dir, 'proxy.tar.gz');
    writeFileSync(join(dir, 'curl.sh'), [
      '#!/bin/sh',
      `printf '%s' "$ALL_PROXY" > "${envCapture}"`,
      'out=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--output" ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'printf "from-curl" > "$out"',
    ].join('\n'), { mode: 0o755 });
    rmSync(fakeBin, { recursive: true, force: true });
    const fs = await import('node:fs');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.renameSync(join(dir, 'curl.sh'), fakeCurl);
    chmodSync(fakeCurl, 0o755);

    await downloadFile(`${base}/archive.tar.gz`, proxyOut, undefined, {
      env: { PATH: `${fakeBin}:${process.env.PATH}` },
      proxyEnv: { ALL_PROXY: 'socks5://127.0.0.1:7891' },
    });
    expect(readFileSync(proxyOut, 'utf8')).toBe('from-curl');
    expect(readFileSync(envCapture, 'utf8')).toBe('socks5://127.0.0.1:7891');

    // Redacts proxy credentials in curl errors.
    writeFileSync(fakeCurl, '#!/bin/sh\necho "curl: (5) Could not resolve proxy: http://alice:s3cr3t@proxy.local:7890" >&2\nexit 5\n', { mode: 0o755 });
    await expect(downloadFile(`${base}/archive.tar.gz`, join(dir, 'fail.tar.gz'), undefined, {
      env: { PATH: `${fakeBin}:${process.env.PATH}` },
      proxyEnv: { HTTPS_PROXY: 'http://alice:s3cr3t@proxy.local:7890' },
    })).rejects.toThrow('http://***@proxy.local:7890');

    // Surfaces custom AbortController reason instead of generic "The operation was aborted".
    const controller = new AbortController();
    controller.abort(new Error('Update timed out after 5 minutes.'));
    await expect(downloadFile(`${base}/archive.tar.gz`, join(dir, 'aborted.tar.gz'), controller.signal, {
      env: { PATH: process.env.PATH }, proxyEnv: {},
    })).rejects.toThrow('Update timed out after 5 minutes.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps a stable gate-runtime inode across Gate versions until the runtime binary changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-stable-rt-'));
  const v1 = join(root, 'versions', 'build.v1');
  const v2 = join(root, 'versions', 'build.v2');
  const v3 = join(root, 'versions', 'build.v3');
  mkdirSync(v1, { recursive: true });
  mkdirSync(v2, { recursive: true });
  mkdirSync(v3, { recursive: true });
  try {
    writeFileSync(join(v1, 'runtime'), 'bun-1.4.5-binary', { mode: 0o755 });
    writeFileSync(join(v2, 'runtime'), 'bun-1.4.5-binary', { mode: 0o755 });
    writeFileSync(join(v3, 'runtime'), 'bun-1.5.0-binary', { mode: 0o755 });

    // Before sync, falls back to the version-local runtime.
    expect(stableRuntimePath(v1, root)).toBe(join(v1, 'runtime'));

    const synced1 = await syncStableRuntime(v1, root);
    expect(synced1).toBe(join(root, 'bin', 'gate-runtime'));
    expect(stableRuntimePath(v1, root)).toBe(synced1);
    const stat1 = statSync(synced1);

    // Next Gate release with identical Bun bytes must leave gate-runtime untouched (same inode & mtime).
    const synced2 = await syncStableRuntime(v2, root);
    expect(synced2).toBe(synced1);
    const stat2 = statSync(synced2);
    expect(stat2.ino).toBe(stat1.ino);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);

    // Upgrading Bun replaces gate-runtime atomically at the same path.
    const synced3 = await syncStableRuntime(v3, root);
    expect(synced3).toBe(synced1);
    expect(readFileSync(synced3, 'utf8')).toBe('bun-1.5.0-binary');
    expect(statSync(synced3).ino).not.toBe(stat1.ino);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
