import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { gateAuth } from '../auth.js';
import { createHtmlPreviewServer } from '../html-preview-server.js';

describe('html preview server', () => {
  const closers: (() => void)[] = [];
  afterEach(() => { while (closers.length) closers.pop()!(); });

  it('serves HTML and relative/root-relative assets confined to the HTML directory on a separate port', async () => {
    const files = new Map<string, string>([
      ['/repo/dist/index.html', '<!doctype html><script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="./style.css">'],
      ['/repo/dist/style.css', 'body { color: red; }'],
      ['/repo/dist/assets/app.js', 'import "./chunk.js"; console.log("ok");'],
      ['/repo/dist/assets/chunk.js', 'export const ok = 1;'],
      ['/repo/secret.txt', 'TOP SECRET'],
    ]);

    const preview = createHtmlPreviewServer(async (_serverId, _threadId, filePath) => {
      const content = files.get(filePath);
      if (content === undefined) throw new Error('ENOENT');
      return { path: filePath, data: Buffer.from(content) };
    });
    const previewPort = await preview.listen('127.0.0.1', 0);
    closers.push(() => preview.close());

    const app = express();
    const auth = gateAuth('test-secret-token', 'inst-1');
    app.use('/api', auth.router);
    app.use(express.json());
    app.use('/api', preview.router);
    const main = app.listen(0, '127.0.0.1');
    await once(main, 'listening');
    closers.push(() => main.close());
    const mainPort = (main.address() as AddressInfo).port;
    const headers = { Authorization: 'Bearer test-secret-token', 'Content-Type': 'application/json' };

    // Non-HTML files are rejected.
    const bad = await fetch(`http://127.0.0.1:${mainPort}/api/servers/s1/sessions/t1/preview`, {
      method: 'POST', headers, body: JSON.stringify({ path: '/repo/secret.txt' }),
    });
    expect(bad.status).toBe(400);

    // Valid HTML creates an isolated preview grant.
    const created = await fetch(`http://127.0.0.1:${mainPort}/api/servers/s1/sessions/t1/preview`, {
      method: 'POST', headers, body: JSON.stringify({ path: '/repo/dist/index.html' }),
    });
    expect(created.status).toBe(200);
    const grant = await created.json() as { port: number; path: string };
    expect(grant.port).toBe(previewPort);
    expect(grant.path).toMatch(/^\/p\/[A-Za-z0-9_-]+\/index\.html$/);

    const previewBase = `http://127.0.0.1:${previewPort}`;
    const entryRes = await fetch(`${previewBase}${grant.path}`);
    expect(entryRes.status).toBe(200);
    expect(entryRes.headers.get('content-type')).toContain('text/html');
    const cookie = entryRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toMatch(/^gate_preview=/);

    // Relative asset under /p/<id>/
    const grantPrefix = grant.path.replace(/\/index\.html$/, '');
    const cssRes = await fetch(`${previewBase}${grantPrefix}/style.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');
    expect(await cssRes.text()).toBe('body { color: red; }');

    // Root-relative /assets/app.js resolved via Referer
    const jsRes = await fetch(`${previewBase}/assets/app.js`, { headers: { Referer: `${previewBase}${grant.path}` } });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('text/javascript');
    expect(await jsRes.text()).toContain('console.log');

    // Nested chunk /assets/chunk.js resolved via preview cookie
    const chunkRes = await fetch(`${previewBase}/assets/chunk.js`, { headers: { Cookie: cookie } });
    expect(chunkRes.status).toBe(200);
    expect(await chunkRes.text()).toBe('export const ok = 1;');

    // Path traversal outside /repo/dist is blocked (both URL-normalized and raw encoded %2e%2e)
    const rawGet = (path: string, extraHeaders: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: previewPort, path, headers: extraHeaders }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(await rawGet(`${grantPrefix}/%2e%2e/secret.txt`)).toBe(403);
    expect(await rawGet('/%2e%2e/secret.txt', { Cookie: cookie })).toBe(403);

    // Non-GET methods rejected on preview port
    const postRes = await fetch(`${previewBase}${grant.path}`, { method: 'POST' });
    expect(postRes.status).toBe(405);

    // Main Gate API rejects cross-origin writes from the preview origin
    const crossOrigin = await fetch(`http://127.0.0.1:${mainPort}/api/servers/s1/sessions/t1/preview`, {
      method: 'POST',
      headers: { ...headers, Origin: previewBase },
      body: JSON.stringify({ path: '/repo/dist/index.html' }),
    });
    expect(crossOrigin.status).toBe(403);
  });
});
