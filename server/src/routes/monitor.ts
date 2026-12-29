import type { Router } from 'express';
import { availableDirectories, excludedDirectories, visibleSessions } from '../visibility.js';
import { fastEtag, isSessionKey, sendCachedJson, text, type RouteContext } from './helpers.js';

export function registerMonitorRoutes(router: Router, { db, agents, gateways, manager, accounts }: RouteContext) {
  router.put('/preferences/simple-mode', (req, res) => {
    const enabled: unknown = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Provide a boolean for simple mode.' });
    db.setSimpleMode(enabled);
    res.json({ simpleMode: enabled });
  });
  router.put('/preferences/pins', (req, res) => {
    const { key, pinned } = req.body ?? {};
    if (!isSessionKey(key) || typeof pinned !== 'boolean') return res.status(400).json({ error: 'Invalid session pin.' });
    db.setSessionPin(key, pinned);
    res.json({ pinnedSessions: db.pinnedSessions() });
  });
  router.post('/preferences/pins/import', (req, res) => {
    const keys: unknown = req.body?.keys;
    if (!Array.isArray(keys)) return res.status(400).json({ error: 'Invalid pinned sessions.' });
    db.importSessionPins(keys.filter(isSessionKey));
    res.json({ pinnedSessions: db.pinnedSessions() });
  });

  const monitorCache = new Map<'local' | 'full', { versionKey?: string; json: string; etag: string; gzip?: Buffer }>();
  router.get('/monitor', async (req, res) => {
    const isLocal = req.query.local === '1';
    const cacheKey = isLocal ? 'local' : 'full';
    const agentRev = agents.monitorVersion?.();
    const remote = await gateways?.monitor(isLocal);
    const remoteRev = gateways ? gateways.monitorVersion() : 0;
    const versionKey = agentRev !== undefined
      ? `${db.monitorVersion()}:${agentRev}:${manager.version()}:${remoteRev}:${accounts?.version() ?? 0}` : undefined;
    let entry = monitorCache.get(cacheKey);
    if (!entry || !versionKey || entry.versionKey !== versionKey) {
      const snapshot = agents.monitor();
      const enrich = (tools: ReturnType<typeof manager.catalog> | undefined) => manager.enrichTools?.(tools) ?? tools;
      const accountRows = db.monitorAccounts().map(account => ({
        ...account,
        installableTools: enrich(gateways?.accountTools(account.id) ?? manager.catalog(account.id)),
        tool: 'ssh', state: 'connected', sessions: [], hasMore: false,
        ...accounts?.status(account.id),
      }));
      const local = [...accountRows, ...snapshot.servers.map((server) => {
        const { settings: visibility, archivedIds } = db.cachedVisibility(server.id);
        // A saved Gate name stays in effect until the session is renamed natively, including after a tool gains rename.
        const names = db.sessionDisplayNames(server.id);
        const visible = visibleSessions(server.sessions, visibility, archivedIds);
        const sessions = names?.size ? visible.map((session) => {
          const name = names.get(session.id);
          return name === undefined ? session : { ...session, name };
        }) : visible;
        const hasFilters = visibility.excludedDirectories.length > 0 || visibility.archivedSessions.length > 0;
        const visibleIds = hasFilters ? new Set(visible.map((session) => session.id)) : undefined;
        const hiddenBusySessions = visibleIds
          ? server.sessions
            .filter((session) => !visibleIds.has(session.id) &&
              (!session || typeof session.state !== 'string' || !session.state || session.state === 'running' || session.state === 'waiting'))
            .map((session) => session.id)
          : [];
        return {
          ...server, sessions,
          hasFilters,
          ...(hasFilters && { hiddenBusy: hiddenBusySessions.length > 0 }),
          ...(hiddenBusySessions.length ? { hiddenBusySessions } : {}),
        };
      })];
      const remoteServers = (remote?.servers ?? []).map((server) =>
        server.installableTools?.length
          ? { ...server, installableTools: enrich(server.installableTools) }
          : server);
      const owners = db.teams.sessionOwners();
      const servers = [...local, ...remoteServers].map(server => {
        const owned = owners.get(server.id);
        if (!owned) return server;
        return { ...server, sessions: server.sessions.map(session => {
          const teamId = owned.get(session.id);
          return teamId ? { ...session, teamId } : session;
        }) };
      });
      const json = JSON.stringify({
        servers,
        gateways: remote?.gateways ?? [],
        simpleMode: db.simpleMode(),
        // Tells clients that `teamId` above is complete, even when no session has one.
        teamSessions: true,
        pinnedSessions: isLocal ? undefined : db.pinnedSessions(),
      });
      if (!entry || entry.json !== json) {
        entry = { versionKey, json, etag: fastEtag(json) };
        monitorCache.set(cacheKey, entry);
      } else {
        entry.versionKey = versionKey;
      }
    }
    sendCachedJson(req, res, entry);
  });

  router.use('/servers/:id/visibility', (req, res, next) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    next();
  });
  router.get('/servers/:id/visibility', (req, res) => {
    const settings = db.getVisibility(req.params.id);
    const owner = db.visibilityOwner(req.params.id);
    const sessions = agents.monitor().servers
      .filter(server => db.visibilityOwner(server.id) === owner)
      .flatMap(server => server.sessions);
    res.json({ ...settings, directoryScope: owner !== req.params.id ? 'account' : 'tool', directories: availableDirectories(sessions, settings) });
  });
  router.put('/servers/:id/visibility', (req, res) => {
    db.setExcludedDirectories(req.params.id, excludedDirectories(req.body.excludedDirectories));
    res.json(db.getVisibility(req.params.id));
  });
  router.post('/servers/:id/sessions/:thread/archive', (req, res) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    db.archiveSession(req.params.id, {
      id: text(req.params.thread, 'session ID', 200),
      name: text(req.body.name, 'session name', 1000),
      cwd: typeof req.body.cwd === 'string' ? req.body.cwd.slice(0, 4096) : '',
    });
    res.json({ archived: true });
  });
  router.delete('/servers/:id/sessions/:thread/archive', (req, res) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    db.restoreSession(req.params.id, req.params.thread);
    res.sendStatus(204);
  });
}
