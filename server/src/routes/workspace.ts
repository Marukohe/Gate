import type { Router } from 'express';
import { MAX_UPLOAD_BYTES, previewSessionFile, sanitizeUploadFilename, sendSessionFile, writeRemoteUpload } from '../session-files.js';
import { searchWorkspace } from '../workspace-search.js';
import { SessionGit } from '../session-git.js';
import { readHandoff } from '../handoff.js';
import { connectSsh } from '../ssh.js';
import { filePath, type RouteContext } from './helpers.js';

export function registerWorkspaceRoutes(router: Router, { db, agents }: RouteContext) {
  router.get('/servers/:id/sessions/:thread/files', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await agents.directory(req.params.id, req.params.thread, req.query.path === undefined ? '.' : filePath(req.query.path)));
  });
  router.get('/servers/:id/sessions/:thread/workspace-search', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { id, thread } = req.params;
    res.json(await searchWorkspace((command) => agents.shell(id, thread, command), req.query.mode, req.query.q));
  });
  router.get('/servers/:id/sessions/:thread/file', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const file = await agents.file(req.params.id, req.params.thread, filePath(req.query.path));
      if (req.query.view === 'preview') return res.json(previewSessionFile(file.path, file.data));
      await sendSessionFile(res, file.path, file.data, req.query.download === '1');
    } catch (error) {
      if (req.query.view === 'preview') return res.status(400).json({ error: `Cannot open file. ${(error as Error).message}` });
      res.status(400).type('text/plain').send(`Cannot open file. ${(error as Error).message}`);
    }
  });
  router.post('/servers/:id/sessions/:thread/files/upload', async (req, res) => {
    const { id, thread } = req.params;
    const server = db.getServer(id);
    if (!server) throw new Error('Server not found');
    // Verify the session exists on this connection before writing to the remote account.
    await agents.workingDirectory(id, thread);
    const name = sanitizeUploadFilename(req.body?.name);
    const raw = req.body?.data;
    if (typeof raw !== 'string' || !raw) throw new Error('File data is required.');
    if (raw.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 4) throw new Error('Each file must be 10 MB or smaller.');
    const data = Buffer.from(raw, 'base64');
    if (!data.length) throw new Error('Empty files cannot be uploaded.');
    if (data.length > MAX_UPLOAD_BYTES) throw new Error('Each file must be 10 MB or smaller.');
    const ssh = await connectSsh(server, AbortSignal.timeout(20_000));
    try {
      res.status(201).json(await writeRemoteUpload(ssh, name, data));
    } finally { ssh.end(); }
  });
  router.get('/servers/:id/sessions/:thread/handoff', async (req, res) => {
    const { id, thread } = req.params;
    const name = db.sessionDisplayName(id, thread);
    res.set('Cache-Control', 'no-store');
    res.json(await readHandoff(async cursor => {
      const detail = await agents.detail(id, thread, cursor);
      return name ? { ...detail, session: { ...detail.session, name } } : detail;
    }));
  });

  const draftGit = (id: string, path: unknown) => {
    const cwd = filePath(path);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    return new SessionGit(command => agents.shell(id, { cwd }, command));
  };
  router.get('/servers/:id/git/worktrees', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await draftGit(req.params.id, req.query.cwd).worktrees());
  });
  router.post('/servers/:id/git/branches', async (req, res) => {
    const repo = draftGit(req.params.id, req.body?.cwd);
    const { mode, branch, directory, head, fromBranch } = req.body;
    const base = { head, branch: fromBranch };
    if (mode === 'worktree') await repo.addWorktree(branch, directory, base);
    else if (mode === 'branch') await repo.createBranch(branch, base);
    else if (mode === 'checkout-worktree') await repo.checkoutWorktree(branch, head, fromBranch);
    else throw new Error('Choose a new branch or worktree.');
    res.status(204).end();
  });

  const git = (id: string, thread: string) => new SessionGit((command) => agents.shell(id, thread, command));
  const gitPath = '/servers/:id/sessions/:thread/git';
  router.get(`${gitPath}/status`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).status());
  });
  router.post(`${gitPath}/sync`, async (req, res) => {
    res.json(await git(req.params.id, req.params.thread).synchronize(req.body?.action, req.body?.branch, req.body?.upstream));
  });
  router.get(`${gitPath}/diff`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).diff(req.query.kind, req.query.path, req.query.originalPath));
  });
  router.get(`${gitPath}/history`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).history(req.query.cursor, req.query.scope));
  });
  router.get(`${gitPath}/commit`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).commitDiff(req.query.hash));
  });
  router.get(`${gitPath}/worktrees`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).worktrees());
  });
  router.post(`${gitPath}/worktrees`, async (req, res) => {
    await git(req.params.id, req.params.thread).addWorktree(req.body?.branch, req.body?.directory);
    res.status(204).end();
  });
}
