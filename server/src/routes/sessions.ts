import type { Router } from 'express';
import { httpErrorBody } from '../http-error.js';
import { inputTurnId } from '../agents/service.js';
import type { Item, ServerEvent, Session, SessionDetail, SideQuestionTurn } from '../types.js';
import { fastEtag, fastHash, filePath, sendCachedJson, text, type RouteContext } from './helpers.js';

const DETAIL_CACHE_MAX = 12;
const DETAIL_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const DETAIL_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const DETAIL_CACHE_TTL = 2 * 60_000;

// Compact immutable fingerprint so backends/fixtures mutating objects in place never cause false cache hits,
// without retaining a duplicate full copy of every item's text and base64 images in memory.
type ItemSnap = readonly [string, Item['kind'], Item['errorCode'], number, string, string | undefined, string | undefined, string | undefined];
type DetailSnap = {
  session: Session;
  items: ItemSnap[];
  requestsHash: string;
  historyVersion: string | undefined;
  turnId: string | null;
  nextCursor: string | null;
  toolName: string | undefined;
  statusNote: string | undefined;
  renameScope: SessionDetail['renameScope'];
  nativeName: string | undefined;
  usageHash: string;
  capabilitiesHash: string;
  displayName: string | undefined;
  nativeRename: boolean;
};
type CachedDetail = {
  snap: DetailSnap;
  json: string;
  etag: string;
  gzip?: Buffer;
  bytes: number;
  lastUsed: number;
};

function snapshotDetail(detail: SessionDetail, displayName: string | undefined, nativeRename: boolean): DetailSnap {
  return {
    session: { ...detail.session },
    items: detail.items.map((item) => {
      const content = item.text ?? '';
      return [
        item.id,
        item.kind,
        item.errorCode,
        content.length,
        fastHash(content),
        item.title,
        item.status,
        item.images?.length ? fastHash(item.images.join('\0')) : undefined,
      ];
    }),
    requestsHash: detail.requests.length ? fastHash(JSON.stringify(detail.requests)) : '',
    historyVersion: detail.historyVersion,
    turnId: detail.turnId,
    nextCursor: detail.nextCursor,
    toolName: detail.toolName,
    statusNote: detail.statusNote,
    renameScope: detail.renameScope,
    nativeName: detail.nativeName,
    usageHash: detail.usage ? fastHash(JSON.stringify(detail.usage)) : '',
    capabilitiesHash: detail.capabilities ? fastHash(JSON.stringify(detail.capabilities)) : '',
    displayName,
    nativeRename,
  };
}

function sameSnap(a: DetailSnap, b: DetailSnap): boolean {
  if (a.displayName !== b.displayName || a.nativeRename !== b.nativeRename ||
      a.historyVersion !== b.historyVersion || a.turnId !== b.turnId || a.nextCursor !== b.nextCursor ||
      a.toolName !== b.toolName || a.statusNote !== b.statusNote ||
      a.renameScope !== b.renameScope || a.nativeName !== b.nativeName ||
      a.requestsHash !== b.requestsHash || a.usageHash !== b.usageHash || a.capabilitiesHash !== b.capabilitiesHash) return false;
  const sa = a.session, sb = b.session;
  if (sa.id !== sb.id || sa.name !== sb.name || sa.cwd !== sb.cwd || sa.projectPath !== sb.projectPath ||
      sa.preview !== sb.preview || sa.state !== sb.state || sa.updatedAt !== sb.updatedAt ||
      sa.canInput !== sb.canInput || sa.compacting !== sb.compacting || sa.model !== sb.model || sa.effort !== sb.effort ||
      sa.serviceTier !== sb.serviceTier || sa.attentionReason !== sb.attentionReason) return false;
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i], y = b.items[i];
    if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2] || x[3] !== y[3] ||
        x[4] !== y[4] || x[5] !== y[5] || x[6] !== y[6] || x[7] !== y[7]) return false;
  }
  return true;
}

function entryBytes(entry: { json: string; gzip?: Buffer }) {
  return Buffer.byteLength(entry.json) + (entry.gzip?.byteLength ?? 0);
}

export function registerSessionRoutes(router: Router, { db, agents }: RouteContext) {
  router.post('/servers/:id/suggest', async (req, res) => {
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableEnded) abort.abort(); });
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
    const result = await agents.isolatedSuggestion(req.params.id, text(req.body?.prompt, 'suggestion prompt'), signal);
    res.json({ result });
  });
  const detailCache = new Map<string, CachedDetail>();
  let cacheBytes = 0;
  const removeCached = (key: string) => {
    const existing = detailCache.get(key);
    if (!existing) return;
    detailCache.delete(key);
    cacheBytes = Math.max(0, cacheBytes - existing.bytes);
  };
  const pruneExpired = (now: number) => {
    for (const [key, value] of detailCache) {
      if (now - value.lastUsed > DETAIL_CACHE_TTL) removeCached(key);
    }
  };
  const sweep = setInterval(() => {
    if (detailCache.size) pruneExpired(Date.now());
  }, 60_000);
  sweep.unref();
  router.post('/servers/:id/sessions', async (req, res) => {
    const cwd = filePath(req.body.cwd);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    const prompt = req.body.prompt === undefined || (typeof req.body.prompt === 'string' && !req.body.prompt.trim())
      ? '' : text(req.body.prompt, 'first message');
    const images = req.body.images;
    if (!prompt && (!Array.isArray(images) || !images.length)) throw new Error('Invalid first message');
    const model = req.body.model === undefined ? undefined : text(req.body.model, 'model', 200);
    const effort = req.body.effort === undefined ? undefined : text(req.body.effort, 'reasoning effort', 50);
    const serviceTier = req.body.serviceTier === undefined ? undefined : text(req.body.serviceTier, 'inference speed', 80);
    const session = await agents.create(req.params.id, cwd);
    try {
      const result = await agents.input(req.params.id, session.id, prompt, undefined, model, effort, images, serviceTier);
      res.status(201).json({ session, turnId: inputTurnId(result) });
    } catch (error) { res.status(201).json({ session, ...httpErrorBody(error as Error) }); }
  });
  router.get('/servers/:id/sessions/:thread', async (req, res) => {
    const { id, thread } = req.params;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const detail = await agents.detail(id, thread, cursor);
    const name = db.sessionDisplayName(id, thread);
    const nativeRename = agents.supportsNativeRename(id);
    const snap = snapshotDetail(detail, name, nativeRename);
    const now = Date.now();
    pruneExpired(now);
    const cacheKey = `${id}\0${thread}\0${cursor ?? ''}`;
    const entry = detailCache.get(cacheKey);
    if (entry && sameSnap(entry.snap, snap)) {
      removeCached(cacheKey);
      entry.lastUsed = now;
      sendCachedJson(req, res, entry);
      entry.bytes = entryBytes(entry);
      detailCache.set(cacheKey, entry);
      cacheBytes += entry.bytes;
      return;
    }
    let payload: unknown = detail;
    if (!nativeRename) {
      payload = {
        ...detail, renameScope: 'display',
        ...(name === undefined ? {} : { nativeName: detail.session.name, session: { ...detail.session, name } }),
      };
    } else if (name !== undefined) payload = { ...detail, session: { ...detail.session, name } };
    const json = JSON.stringify(payload);
    const etag = entry && entry.json === json ? entry.etag : fastEtag(json);
    const fresh: CachedDetail = entry && entry.json === json
      ? { ...entry, snap, lastUsed: now }
      : { snap, json, etag, bytes: 0, lastUsed: now };
    removeCached(cacheKey);
    sendCachedJson(req, res, fresh);
    fresh.bytes = entryBytes(fresh);
    if (fresh.bytes <= DETAIL_CACHE_MAX_ENTRY_BYTES) {
      while (detailCache.size >= DETAIL_CACHE_MAX || (detailCache.size > 0 && cacheBytes + fresh.bytes > DETAIL_CACHE_MAX_BYTES)) {
        const oldest = detailCache.keys().next().value;
        if (oldest === undefined) break;
        removeCached(oldest);
      }
      detailCache.set(cacheKey, fresh);
      cacheBytes += fresh.bytes;
    }
  });
  router.post('/servers/:id/sessions/:thread/recover', async (req, res) => {
    const cwd = filePath(req.body.cwd);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    await agents.recoverSession(req.params.id, req.params.thread, cwd);
    res.sendStatus(204);
  });
  router.post('/servers/:id/sessions/:thread/input', async (req, res) => {
    const message = req.body.text === undefined || (typeof req.body.text === 'string' && !req.body.text.trim()) ? '' : text(req.body.text, 'message');
    res.json(await agents.input(
      req.params.id, req.params.thread, message,
      req.body.turnId ? text(req.body.turnId, 'turn ID', 200) : undefined,
      req.body.model === undefined ? undefined : text(req.body.model, 'model', 200),
      req.body.effort === undefined ? undefined : text(req.body.effort, 'reasoning effort', 50),
      req.body.images,
      req.body.serviceTier === undefined ? undefined : text(req.body.serviceTier, 'inference speed', 80),
    ));
  });
  router.post('/servers/:id/sessions/:thread/model', async (req, res) => {
    res.json({ models: await agents.selectModel(req.params.id, req.params.thread, text(req.body.model, 'model', 200)) });
  });
  router.post('/servers/:id/sessions/:thread/shell', async (req, res) => {
    const command = text(req.body.command, 'shell command', 32_000);
    res.json(await agents.shell(req.params.id, req.params.thread, command));
  });
  router.post('/servers/:id/sessions/:thread/side-question', async (req, res) => {
    const question = text(req.body.question, 'side question', 32_000);
    let history: SideQuestionTurn[] | undefined;
    if (req.body.history !== undefined) {
      if (!Array.isArray(req.body.history) || req.body.history.length > 20) throw new Error('Invalid side chat history');
      history = req.body.history.map((entry: unknown) => {
        if (!entry || typeof entry !== 'object') throw new Error('Invalid side chat history');
        const pair = entry as Record<string, unknown>;
        return {
          question: text(pair.question, 'side question', 32_000),
          response: text(pair.response, 'side response', 64_000),
        };
      });
    }
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    try {
      const result = await agents.sideQuestion(req.params.id, req.params.thread, question, history, controller.signal);
      if (!res.writableEnded) res.json(result);
    } finally {
      res.off('close', cancel);
    }
  });
  router.post('/servers/:id/sessions/:thread/rename', async (req, res) => {
    const { id, thread } = req.params;
    if (agents.supportsNativeRename(id)) {
      await agents.rename(id, thread, text(req.body.name, 'session name', 1000));
      if (db.sessionDisplayName(id, thread) !== undefined) {
        db.setSessionDisplayName(id, thread, null);
        agents.emit('event', { serverId: id, threadId: thread, type: 'changed' } satisfies ServerEvent);
      }
    } else {
      const name = req.body.name === null ? null : text(req.body.name, 'session name', 1000);
      // Resolve the original session before writing a display preference.
      await agents.workingDirectory(id, thread);
      db.setSessionDisplayName(id, thread, name);
      agents.emit('event', { serverId: id, threadId: thread, type: 'changed' } satisfies ServerEvent);
    }
    res.json({ renamed: true });
  });
  router.post('/servers/:id/sessions/:thread/fork', async (req, res) => {
    const { id, thread } = req.params;
    const session = await agents.fork(id, thread);
    // Gate display names are not native; carry them to the copy.
    const name = db.sessionDisplayName(id, thread);
    if (name) { db.setSessionDisplayName(id, session.id, name); session.name = name; }
    res.status(201).json({ session });
  });
  router.post('/servers/:id/sessions/:thread/compact', async (req, res) => {
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    try {
      await agents.compact(req.params.id, req.params.thread, controller.signal);
      if (!res.writableEnded) res.json({ compacted: true });
    } finally {
      res.off('close', cancel);
    }
  });
  router.post('/servers/:id/sessions/:thread/interrupt', async (req, res) => {
    res.json(await agents.interrupt(req.params.id, req.params.thread, text(req.body.turnId, 'turn ID', 200)));
  });
  router.post('/servers/:id/sessions/:thread/requests/:request', async (req, res) => {
    await agents.answer(req.params.id, req.params.thread, req.params.request, req.body);
    res.json({ sent: true });
  });
}
