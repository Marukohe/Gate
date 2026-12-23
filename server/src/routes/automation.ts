import type { Router } from 'express';
import { imageInputs } from '../images.js';
import { nextScheduledRun } from '../schedule-timing.js';
import { scheduleSettings, text, type RouteContext } from './helpers.js';

export function registerAutomationRoutes(router: Router, { db, agents, gateways }: RouteContext) {
  router.get('/servers/:id/sessions/:thread/todos', (req, res) => {
    const { id, thread } = req.params;
    const server = db.getServer(id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    res.json({ todos: db.todos.list(id, thread), acceptsBatch: true });
  });
  router.post('/servers/:id/sessions/:thread/todos', async (req, res) => {
    const { id, thread } = req.params;
    const server = db.getServer(id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    if (!agents.supportsTodos(id)) return res.status(409).json({ error: 'This tool does not support todo lists.' });
    const batch: unknown = req.body?.prompts;
    const images = imageInputs(req.body?.images);
    if (batch !== undefined && (!Array.isArray(batch) || !batch.length || batch.length > 100)) {
      throw new Error('Add between 1 and 100 tasks at a time.');
    }
    if (batch !== undefined && images.length) {
      throw new Error('Attach images to one task at a time.');
    }
    const prompts = batch !== undefined
      ? batch.map((value: unknown) => {
        const prompt = text(value, 'task');
        if (prompt.startsWith('!')) throw new Error('Enter an AI task without the shell prefix.');
        return prompt;
      })
      : [(() => {
        const raw = req.body?.prompt;
        if (images.length && (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim()))) return '';
        const prompt = text(raw, 'task');
        if (prompt.startsWith('!')) throw new Error('Enter an AI task without the shell prefix.');
        return prompt;
      })()];
    const sessionId = text(thread, 'session ID', 200);
    await agents.workingDirectory(id, sessionId);
    if (batch === undefined) res.status(201).json(db.todos.add(id, sessionId, prompts[0], images.length ? images : undefined));
    else res.status(201).json({ todos: db.todos.addMany(id, sessionId, prompts) });
  });
  router.delete('/servers/:id/sessions/:thread/todos/:todo', (req, res) => {
    const { id, thread, todo } = req.params;
    const taskId = Number(todo);
    if (!Number.isSafeInteger(taskId) || taskId < 1) return res.status(400).json({ error: 'Invalid task ID.' });
    if (!db.todos.remove(id, thread, taskId)) return res.status(409).json({ error: 'This task has already started or was removed.' });
    res.status(204).end();
  });
  router.get('/schedules', async (req, res) => {
    const local = db.schedules.list();
    const peers = await gateways?.schedules(req.query.local === '1');
    res.set('Cache-Control', 'no-store');
    res.json({ schedules: [...local, ...peers?.schedules ?? []], unavailable: peers?.unavailable ?? [] });
  });
  router.post('/servers/:id/schedules', (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    const settings = scheduleSettings(req.body ?? {});
    res.status(201).json(db.schedules.create(server.id, settings, nextScheduledRun(settings, Date.now())));
  });
  router.post('/servers/:id/sessions/:thread/schedules', async (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    const { thread } = req.params;
    const cwd = await agents.workingDirectory(server.id, thread);
    const settings = scheduleSettings({ ...req.body, cwd });
    res.status(201).json(db.schedules.create(server.id, settings, nextScheduledRun(settings, Date.now()), thread));
  });
  router.put('/servers/:id/schedules/:schedule', (req, res) => {
    const current = db.schedules.get(req.params.id, req.params.schedule);
    if (!current) return res.status(404).json({ error: 'Schedule not found.' });
    const settings = scheduleSettings(current.sessionId ? { ...req.body, cwd: current.cwd } : req.body ?? {});
    if (typeof req.body.enabled !== 'boolean') throw new Error('Choose whether the schedule is enabled.');
    const nextRunAt = req.body.enabled ? nextScheduledRun(settings, Date.now()) : null;
    res.json(db.schedules.update(current.serverId, current.id, settings, nextRunAt));
  });
  router.delete('/servers/:id/schedules/:schedule', (req, res) => {
    db.schedules.remove(req.params.id, req.params.schedule);
    res.sendStatus(204);
  });
}
