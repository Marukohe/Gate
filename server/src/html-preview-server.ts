import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { posix } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Router } from 'express';

export type PreviewFileReader = (serverId: string, threadId: string, path: string) => Promise<{ path: string; data: Buffer }>;

interface PreviewGrant {
  id: string;
  serverId: string;
  threadId: string;
  rootDir: string;
  entry: string;
  expiresAt: number;
  active: number;
  queue: (() => void)[];
}

const GRANT_TTL_MS = 30 * 60_000;
const MAX_GRANTS = 64;
const MAX_CONCURRENT_READS = 4;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{24,64}$/;
const PREVIEW_COOKIE = 'gate_preview';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

function mimeFor(filePath: string) {
  return MIME_TYPES[posix.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(name + '=')) return trimmed.slice(name.length + 1);
  }
  return undefined;
}

function grantFromReferer(referer: string | undefined): string | undefined {
  if (!referer) return undefined;
  try {
    const pathname = new URL(referer).pathname;
    const match = /^\/p\/([A-Za-z0-9_-]{24,64})(?:\/|$)/.exec(pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function decodePath(raw: string): string | null {
  try {
    const decoded = raw.split('/').map((segment) => decodeURIComponent(segment)).join('/');
    return /[\0\r\n]/.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function confinedPath(rootDir: string, relative: string): string | null {
  const cleanRoot = posix.resolve('/', rootDir);
  const resolved = posix.resolve(cleanRoot, relative.replace(/^\/+/, ''));
  const prefix = cleanRoot === '/' ? '/' : cleanRoot + '/';
  if (resolved !== cleanRoot && !resolved.startsWith(prefix)) return null;
  return resolved;
}

async function withConcurrency<T>(grant: PreviewGrant, fn: () => Promise<T>): Promise<T> {
  if (grant.active >= MAX_CONCURRENT_READS) {
    await new Promise<void>((resolve) => grant.queue.push(resolve));
  }
  grant.active++;
  try { return await fn(); }
  finally { grant.active--; grant.queue.shift()?.(); }
}

export interface HtmlPreviewServer {
  router: Router;
  port: () => number | undefined;
  listen: (host: string, preferredPort: number) => Promise<number>;
  close: () => void;
}

export function createHtmlPreviewServer(readFile: PreviewFileReader, configuredOrigin?: string): HtmlPreviewServer {
  const grants = new Map<string, PreviewGrant>();
  let listeningPort: number | undefined;

  const prune = () => {
    const now = Date.now();
    for (const [id, grant] of grants) {
      if (grant.expiresAt <= now) grants.delete(id);
    }
    while (grants.size > MAX_GRANTS) {
      const oldest = grants.keys().next().value;
      if (oldest === undefined) break;
      grants.delete(oldest);
    }
  };

  const getGrant = (id: string | undefined): PreviewGrant | undefined => {
    if (!id || !GRANT_ID_RE.test(id)) return undefined;
    const grant = grants.get(id);
    if (!grant) return undefined;
    if (grant.expiresAt <= Date.now()) {
      grants.delete(id);
      return undefined;
    }
    grant.expiresAt = Date.now() + GRANT_TTL_MS;
    return grant;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Method not allowed');
      return;
    }
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?', 2)[0];
    const decoded = decodePath(pathname);
    if (!decoded) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Invalid path');
      return;
    }
    let grant: PreviewGrant | undefined;
    let relativePath = '';
    let directGrantRoute = false;
    const direct = /^\/p\/([A-Za-z0-9_-]{24,64})(?:\/(.*))?$/.exec(decoded);
    if (direct) {
      grant = getGrant(direct[1]);
      relativePath = direct[2] || grant?.entry || '';
      directGrantRoute = true;
    } else {
      const refId = grantFromReferer(req.headers.referer);
      grant = getGrant(refId) ?? getGrant(parseCookie(req.headers.cookie, PREVIEW_COOKIE));
      relativePath = decoded.replace(/^\/+/, '');
    }
    if (!grant || !relativePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Preview not found');
      return;
    }
    const target = confinedPath(grant.rootDir, relativePath);
    if (!target) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Forbidden');
      return;
    }
    try {
      const file = await withConcurrency(grant, () => readFile(grant!.serverId, grant!.threadId, target));
      const mime = mimeFor(file.path);
      const headers: Record<string, string | number> = {
        'Content-Type': mime,
        'Content-Length': file.data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      };
      if (directGrantRoute && mime.startsWith('text/html')) {
        headers['Set-Cookie'] = `${PREVIEW_COOKIE}=${grant.id}; Path=/; HttpOnly; SameSite=Lax`;
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(file.data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Preview error');
    });
  });

  const router = Router();
  router.post('/servers/:id/sessions/:thread/preview', async (req, res) => {
    if (!listeningPort && !configuredOrigin) {
      return res.status(503).json({ error: 'Preview server is unavailable.' });
    }
    const rawPath = req.body?.path;
    if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 4096 || /[\0\r\n]/.test(rawPath) || !/\.html?$/i.test(rawPath)) {
      return res.status(400).json({ error: 'Choose an HTML file to preview.' });
    }
    const { id: serverId, thread: threadId } = req.params;
    const loaded = await readFile(serverId, threadId, rawPath);
    const rootDir = posix.dirname(loaded.path);
    const entry = posix.basename(loaded.path);
    prune();
    const id = randomBytes(24).toString('base64url');
    grants.set(id, {
      id, serverId, threadId, rootDir, entry,
      expiresAt: Date.now() + GRANT_TTL_MS,
      active: 0, queue: [],
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      port: listeningPort,
      origin: configuredOrigin || undefined,
      path: `/p/${id}/${encodeURIComponent(entry)}`,
    });
  });

  const listenOn = (host: string, port: number) => new Promise<number>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListen);
      reject(error);
    };
    const onListen = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo;
      listeningPort = addr.port;
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(port, host);
  });

  return {
    router,
    port: () => listeningPort,
    async listen(host: string, preferredPort: number) {
      try {
        return await listenOn(host, preferredPort);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && preferredPort !== 0) {
          return listenOn(host, 0);
        }
        throw error;
      }
    },
    close() {
      grants.clear();
      server.close();
      server.closeAllConnections?.();
    },
  };
}
