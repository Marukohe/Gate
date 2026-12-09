import type { Router } from 'express';
import type { Item, ServerEvent, Session, SessionDetail } from '../types.js';
import { fastEtag, filePath, sendCachedJson, text, type RouteContext } from './helpers.js';

const DETAIL_CACHE_MAX = 64;

// Immutable value snapshot so backends/fixtures mutating detail or session objects in place never cause false cache hits.
type ItemSnap = readonly [string, Item['kind'], string, string | undefined, string | undefined, readonly string[] | undefined];
type DetailSnap = {
  session: Session;
  items: ItemSnap[];
  requestsJson: string;
  historyVersion: string | undefined;
  turnId: string | null;
  nextCursor: string | null;
  toolName: string | undefined;
  statusNote: string | undefined;
  renameScope: SessionDetail['renameScope'];
  nativeName: string | undefined;
  usageJson: string;
  capabilitiesJson: string;
  displayName: string | undefined;
  nativeRename: boolean;
};
type CachedDetail = {
  snap: DetailSnap;
  json: string;
  etag: string;
  gzip?: Buffer;
};

function snapshotDetail(detail: SessionDetail, displayName: string | undefined, nativeRename: boolean): DetailSnap {
  return {
    session: { ...detail.session },
    items: detail.items.map(i => [i.id, i.kind, i.text, i.title, i.status, i.images ? [...i.images] : undefined]),
    requestsJson: detail.requests.length ? JSON.stringify(detail.requests) : '',
    historyVersion: detail.historyVersion,
    turnId: detail.turnId,
    nextCursor: detail.nextCursor,
    toolName: detail.toolName,
    statusNote: detail.statusNote,
    renameScope: detail.renameScope,
    nativeName: detail.nativeName,
    usageJson: detail.usage ? JSON.stringify(detail.usage) : '',
    capabilitiesJson: detail.capabilities ? JSON.stringify(detail.capabilities) : '',
    displayName,
    nativeRename,
  };
}

function sameSnap(a: DetailSnap, b: DetailSnap): boolean {
  if (a.displayName !== b.displayName || a.nativeRename !== b.nativeRename ||
      a.historyVersion !== b.historyVersion || a.turnId !== b.turnId || a.nextCursor !== b.nextCursor ||
      a.toolName !== b.toolName || a.statusNote !== b.statusNote ||
      a.renameScope !== b.renameScope || a.nativeName !== b.nativeName ||
      a.requestsJson !== b.requestsJson || a.usageJson !== b.usageJson || a.capabilitiesJson !== b.capabilitiesJson) return false;
  const sa = a.session, sb = b.session;
  if (sa.id !== sb.id || sa.name !== sb.name || sa.cwd !== sb.cwd || sa.projectPath !== sb.projectPath ||
      sa.preview !== sb.preview || sa.state !== sb.state || sa.updatedAt !== sb.updatedAt ||
      sa.canInput !== sb.canInput || sa.model !== sb.model || sa.effort !== sb.effort ||
      sa.serviceTier !== sb.serviceTier || sa.attentionReason !== sb.attentionReason) return false;
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i], y = b.items[i];
    if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2] || x[3] !== y[3] || x[4] !== y[4]) return false;
    if ((x[5]?.length ?? 0) !== (y[5]?.length ?? 0)) return false;
    if (x[5] && y[5] && x[5].some((src, idx) => src !== y[5]![idx])) return false;
  }
  return true;
}

export function registerSessionRoutes(router: Router, { db, agents }: RouteContext) {
  const detailCache = new Map<string, CachedDetail>();
  router.post('/servers/:id/sessions', async (req, res) => {
    const cwd = filePath(req.body.cwd);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    const prompt = text(req.body.prompt, 'first message');
    const session = await agents.create(req.params.id, cwd);
    try { await agents.input(req.params.id, session.id, prompt); res.status(201).json({ session }); }
    catch (error) { res.status(201).json({ session, error: (error as Error).message }); }
  });
  router.get('/servers/:id/sessions/:thread', async (req, res) => {
    const { id, thread } = req.params;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const detail = await agents.detail(id, thread, cursor);
    const name = db.sessionDisplayName(id, thread);
    const nativeRename = agents.supportsNativeRename(id);
    const snap = snapshotDetail(detail, name, nativeRename);
    const cacheKey = `${id}\0${thread}\0${cursor ?? ''}`;
    let entry = detailCache.get(cacheKey);
    if (entry && sameSnap(entry.snap, snap)) {
      detailCache.delete(cacheKey);
      detailCache.set(cacheKey, entry);
      sendCachedJson(req, res, entry);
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
    entry = entry && entry.json === json
      ? { ...entry, snap }
      : { snap, json, etag: fastEtag(json) };
    detailCache.delete(cacheKey);
    if (detailCache.size >= DETAIL_CACHE_MAX) {
      const oldest = detailCache.keys().next().value;
      if (oldest !== undefined) detailCache.delete(oldest);
    }
    detailCache.set(cacheKey, entry);
    sendCachedJson(req, res, entry);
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
  router.post('/servers/:id/sessions/:thread/interrupt', async (req, res) => {
    res.json(await agents.interrupt(req.params.id, req.params.thread, text(req.body.turnId, 'turn ID', 200)));
  });
  router.post('/servers/:id/sessions/:thread/requests/:request', async (req, res) => {
    await agents.answer(req.params.id, req.params.thread, req.params.request, req.body);
    res.json({ sent: true });
  });
}
