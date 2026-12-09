import type { Router } from 'express';
import type { ServerEvent } from '../types.js';
import { fastEtag, filePath, sendCachedJson, text, type RouteContext } from './helpers.js';

export function registerSessionRoutes(router: Router, { db, agents }: RouteContext) {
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
    let payload: unknown = detail;
    const name = db.sessionDisplayName(id, thread);
    if (!agents.supportsNativeRename(id)) {
      payload = {
        ...detail, renameScope: 'display',
        ...(name === undefined ? {} : { nativeName: detail.session.name, session: { ...detail.session, name } }),
      };
    } else if (name !== undefined) payload = { ...detail, session: { ...detail.session, name } };
    const json = JSON.stringify(payload);
    sendCachedJson(req, res, { json, etag: fastEtag(json) });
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
