import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { Router, type RequestHandler } from 'express';
import { WebSocket } from 'ws';
import { SignedOutError } from './agents/backend.js';
import { validToken } from './auth.js';
import type { Database, GatewayConnection } from './db.js';
import type { Gateway, GatewayStatus, GateUpdateStatus, MonitorServer, MonitorTool, PublicServer, ScheduledPrompt, Server, ServerEvent, ToolInventory } from './types.js';

const protocol = 1;
const publicGateway = ({ id, name, url }: GatewayConnection): Gateway => ({ id, name, url });
const qualified = (peer: GatewayConnection, id: string) => `${peer.id}~${id}`;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const accountReleasePattern = /\/releases\/([^/]+)\/server\/dist\/gateways\.[jt]s$/;

function accountRelease() {
  const configured = process.env.GATE_ACCOUNT_RELEASE?.trim();
  if (configured) return configured;
  return accountReleasePattern.exec(fileURLToPath(import.meta.url))?.[1];
}

function gatewayUrl(value: unknown) {
  if (typeof value === 'string') {
    try {
      const url = new URL(value.trim());
      if (['http:', 'https:'].includes(url.protocol) && url.pathname === '/' && !url.username &&
          !url.password && !url.search && !url.hash) return url.origin;
    } catch { /* Report the expected address format below. */ }
  }
  throw new Error('Enter the HTTP or HTTPS address of another Gate.');
}

class PeerApiError extends Error {
  constructor(readonly status: number) {
    super(status === 401 || status === 403 ? 'Gate rejected its access token.' : `Gate API returned HTTP ${status}.`);
  }
}

async function peerJson<T>(peer: Pick<GatewayConnection, 'url' | 'token'>, path: string, body?: object, timeout = 3_000) {
  let response: globalThis.Response;
  try {
    response = await fetch(peer.url + path, {
      headers: { Authorization: `Bearer ${peer.token}`, ...(body && { 'Content-Type': 'application/json' }) },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (response.ok) return await response.json() as T;
  } catch { throw new Error('Could not reach the Gate API.'); }
  await response.body?.cancel();
  throw new PeerApiError(response.status);
}

interface Link {
  peer: GatewayConnection;
  // An account Gate runs this Gate's own connections for one SSH account. Its IDs stay unqualified and its
  // servers display the parent's saved connection (or SSH account), so IDs, names and preferences carry over.
  account?: (connectionId?: string) => Server | undefined;
  socket?: WebSocket;
  terminals: Set<WebSocket>;
  retry?: NodeJS.Timeout;
  monitor?: Promise<void>;
  monitorEtag?: string;
  monitoredAt?: number;
  snapshot: MonitorServer[];
  settings: PublicServer[];
  toolInventory?: { platform: string; tools: Map<string, { version?: string; latest?: string }> };
  doneToolJobs?: Set<string>;
  error?: string;
}

const linkId = (link: Link, id: string) => link.account ? id : qualified(link.peer, id);
function asAccount<T extends { name: string; host: string; port?: number; username: string; sshAccountId?: string }>(link: Link, server: T): T {
  const account = link.account?.((server as { id?: string }).id);
  if (!account) return server;
  return { ...server, name: account.name, host: account.host, port: account.port, username: account.username,
    sshAccountId: account.sshAccountId ?? account.id };
}

export class Gateways {
  private links = new Map<string, Link>();
  private rev = 1;
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, noDelay: true });
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, noDelay: true });
  // local marks events from account Gates, which serve this Gate's own connections and reach peers like local data.
  constructor(private db: Database, private publish: (event: ServerEvent, local?: boolean) => void) {
    for (const peer of db.listGateways()) this.connect(peer);
  }

  monitorVersion() { return this.rev; }

  private connect(peer: GatewayConnection, account?: Link['account']) {
    const link: Link = { peer, account, snapshot: [], settings: [], terminals: new Set() };
    this.links.set(peer.id, link);
    this.rev++;
    this.openSocket(link);
  }

  private openSocket(link: Link) {
    const address = new URL('/ws?local=1', link.peer.url);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(address, {
      headers: { Authorization: `Bearer ${link.peer.token}` },
      handshakeTimeout: 5_000, maxPayload: 16 * 1024 * 1024,
    });
    link.socket = socket;
    socket.on('open', () => {
      for (const server of link.snapshot) this.publish({ type: 'changed', serverId: linkId(link, server.id) }, !!link.account);
    });
    socket.on('message', (data) => {
      if (this.links.get(link.peer.id) !== link) return;
      try {
        const event = JSON.parse(data.toString()) as ServerEvent;
        if (typeof event.serverId === 'string' && identifier.test(event.serverId) &&
          ['changed', 'disconnected', 'item', 'delta'].includes(event.type)) {
          this.publish({ ...event, serverId: linkId(link, event.serverId) }, !!link.account);
        }
      } catch { /* Invalid frames never affect local sessions. */ }
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      if (this.links.get(link.peer.id) !== link) return;
      for (const server of link.snapshot) this.publish({ type: 'disconnected', serverId: linkId(link, server.id) }, !!link.account);
      link.retry = setTimeout(() => this.openSocket(link), 3_000);
      link.retry.unref();
    });
  }

  private disconnect(id: string) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    this.rev++;
    clearTimeout(link.retry);
    link.socket?.terminate();
    for (const terminal of link.terminals) terminal.terminate();
  }

  close() {
    for (const id of this.links.keys()) this.disconnect(id);
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  attachAccount(peer: GatewayConnection, account: (connectionId?: string) => Server | undefined) {
    this.disconnect(peer.id);
    this.connect(peer, account);
    // Learn the account Gate's connection IDs right away so routed requests do not wait for a browser poll.
    void this.monitor().catch(() => {});
  }
  private async ownerAfterRefresh(id: string) {
    const owner = this.owner(id);
    if (owner || ![...this.links.values()].some((link) => link.account && !link.snapshot.length)) return owner;
    await this.monitor().catch(() => {});
    return this.owner(id);
  }
  detachAccount(id: string) { if (this.links.get(id)?.account) this.disconnect(id); }
  private peers() { return [...this.links.values()].filter((link) => !link.account); }
  // An account Gate manages tools for its own local account; the parent addresses it by its SSH account ID.
  private accountOwner(accountId: string) {
    const link = this.links.get(accountId);
    const localId = link?.account ? link.snapshot.find((server) => server.tool === 'ssh')?.id : undefined;
    return link && localId && identifier.test(localId) ? { link, localId } : undefined;
  }
  accountTools(accountId: string): MonitorTool[] | undefined {
    const link = this.links.get(accountId);
    const tools = link?.account ? link.snapshot.find((server) => server.tool === 'ssh')?.installableTools : undefined;
    if (!tools || !link?.toolInventory) return tools;
    const { platform, tools: fallback } = link.toolInventory;
    return tools.map((item) => {
      if (item.version) return item;
      const detected = fallback.get(item.id);
      if (!detected?.version) return item;
      return { ...item, version: detected.version, ...(detected.latest ? { latest: detected.latest } : {}), platform: item.platform ?? platform };
    });
  }
  observedTools() {
    const tools: { id: string; version?: string; platform?: string }[] = [];
    for (const link of this.links.values()) {
      if (link.account) {
        const accountTools = this.accountTools(link.peer.id);
        if (accountTools) for (const item of accountTools) tools.push(item);
        continue;
      }
      for (const server of link.snapshot) {
        if (!server.installableTools?.length) continue;
        for (const item of server.installableTools) tools.push(item);
      }
    }
    return tools;
  }
  private async refreshLinkInventory(link: Link) {
    const localId = link.snapshot.find((server) => server.tool === 'ssh')?.id;
    if (!localId || !identifier.test(localId)) return;
    const inv = await peerJson<ToolInventory>(link.peer, `/api/servers/${encodeURIComponent(localId)}/ai-tools`, undefined, 30_000);
    if (inv && Array.isArray(inv.tools)) {
      link.toolInventory = {
        platform: inv.platform,
        tools: new Map(inv.tools.filter((tool) => !!tool.version).map((tool) => [tool.id, { version: tool.version, latest: tool.latest }])),
      };
      this.rev++;
    }
  }
  async probeAccountTools(includePeers = false, onlyMissingVersions = false) {
    const links = this.scope(!includePeers);
    await Promise.allSettled(links.map(async (link) => {
      if (onlyMissingVersions && link.account) {
        const existing = this.accountTools(link.peer.id);
        if (existing?.some((item) => !!item.version)) return;
      }
      try {
        await peerJson(link.peer, '/api/ai-tools/check?local=1', {}, 25_000);
        link.toolInventory = undefined;
      } catch (error) {
        // Older account Gates lack POST /api/ai-tools/check; fall back to their existing inventory endpoint.
        if (link.account && error instanceof PeerApiError && error.status === 404) {
          await this.refreshLinkInventory(link);
        }
      }
    }));
    if (links.length) await this.monitor(!includePeers);
  }

  private owner(id: string) {
    const delimiter = id.indexOf('~');
    if (delimiter < 0) {
      for (const link of this.links.values()) {
        if (link.account && (link.snapshot.some((server) => server.id === id) || link.settings.some((server) => server.id === id))) {
          return { link, localId: id };
        }
      }
      return;
    }
    const link = this.links.get(id.slice(0, delimiter));
    const localId = id.slice(delimiter + 1);
    if (!link || link.account || !identifier.test(localId)) throw new Error('Gate connection not found.');
    return { link, localId };
  }

  terminal(id: string, query: URLSearchParams) {
    const owner = this.owner(id) ?? (query.get('session')?.startsWith('login:') ? this.accountOwner(id) : undefined);
    if (!owner) return;
    const { link, localId } = owner;
    const address = new URL('/ws/terminal', link.peer.url);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    address.search = new URLSearchParams({ ...Object.fromEntries(query), server: localId }).toString();
    const socket = new WebSocket(address, {
      headers: { Authorization: `Bearer ${link.peer.token}` }, handshakeTimeout: 5_000, maxPayload: 256 * 1024,
    });
    link.terminals.add(socket);
    socket.once('close', () => link.terminals.delete(socket));
    return socket;
  }

  async readSessionFile(id: string, threadId: string, filePath: string): Promise<{ path: string; data: Buffer } | undefined> {
    const owner = this.owner(id);
    if (!owner) return undefined;
    const { link, localId } = owner;
    const url = `${link.peer.url}/api/servers/${encodeURIComponent(localId)}/sessions/${encodeURIComponent(threadId)}/file?${new URLSearchParams({ path: filePath, download: '1' })}`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${link.peer.token}` },
      redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`File unavailable (${response.status})`);
    }
    return { path: filePath, data: Buffer.from(await response.arrayBuffer()) };
  }

  // Gate's own requests to the owner of a connection. Returns undefined when this Gate runs the connection itself.
  async call<T>(id: string, path: string, body?: object, signal?: AbortSignal): Promise<{ value: T } | undefined> {
    const owner = await this.ownerAfterRefresh(id);
    if (!owner) return undefined;
    const { link, localId } = owner;
    const timeout = AbortSignal.timeout(90_000);
    let response: globalThis.Response;
    try {
      response = await fetch(`${link.peer.url}/api/servers/${encodeURIComponent(localId)}${path}`, {
        headers: { Authorization: `Bearer ${link.peer.token}`, ...(body && { 'Content-Type': 'application/json' }) },
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch { throw new Error(`Could not reach ${link.peer.name}.`); }
    if (response.ok) return { value: (response.status === 204 ? null : await response.json()) as T };
    const failure = await response.json().catch(() => null) as { error?: unknown; errorCode?: unknown } | null;
    if (failure?.errorCode === 'signed_out' && typeof failure.error === 'string' && response.status !== 401 && response.status !== 403) {
      throw new SignedOutError(failure.error);
    }
    throw new Error(typeof failure?.error === 'string' && response.status !== 401 && response.status !== 403
      ? failure.error : new PeerApiError(response.status).message);
  }

  // Peers read only local data to avoid relay loops. Account Gates serve this Gate's own connections, so they count as local.
  private scope(accountsOnly: boolean) { return [...this.links.values()].filter((link) => !accountsOnly || link.account); }

  private pollLink(link: Link, maxAgeMs = 0) {
    // Background team checks can share a recent browser or Live Activity poll.
    if (maxAgeMs && !link.monitor && link.monitoredAt && Date.now() - link.monitoredAt < maxAgeMs) return;
    link.monitor ??= (async () => {
      let response: globalThis.Response;
      try {
        response = await fetch(link.peer.url + '/api/monitor?local=1', {
          headers: {
            Authorization: `Bearer ${link.peer.token}`,
            ...(link.monitorEtag && { 'If-None-Match': link.monitorEtag }),
          },
          redirect: 'error', signal: AbortSignal.timeout(3_000),
        });
      } catch { throw new Error('Could not reach the Gate API.'); }
      if (response.status === 304 && link.monitorEtag) {
        await response.body?.cancel();
        if (link.error !== undefined) { link.error = undefined; this.rev++; }
        return;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new PeerApiError(response.status);
      }
      const { servers } = await response.json() as { servers: MonitorServer[] };
      if (!Array.isArray(servers)) throw new Error('Invalid Gate monitor response.');
      link.snapshot = servers.filter((server) => typeof server?.id === 'string' && identifier.test(server.id) && Array.isArray(server.sessions));
      link.monitorEtag = response.headers.get('etag') ?? undefined;
      link.error = undefined;
      this.rev++;
      if (link.account && link.toolInventory) {
        const doneIds = (link.snapshot.find((server) => server.tool === 'ssh')?.installableTools ?? [])
          .filter((tool) => tool.job?.phase === 'done' && tool.job.id)
          .map((tool) => tool.job!.id);
        link.doneToolJobs ??= new Set();
        let newlyCompleted = false;
        for (const id of doneIds) {
          if (!link.doneToolJobs.has(id)) { link.doneToolJobs.add(id); newlyCompleted = true; }
        }
        if (newlyCompleted) void this.refreshLinkInventory(link).catch(() => {});
      }
    })().catch((error: Error) => {
      if (link.error !== error.message) { link.error = error.message; this.rev++; }
    })
      .finally(() => { link.monitor = undefined; link.monitoredAt = Date.now(); });
    return link.monitor;
  }

  accountServerIds(accountId: string): string[] {
    const link = this.links.get(accountId);
    if (!link?.account) return [];
    const ids = new Set<string>();
    for (const server of link.snapshot) if (server.tool !== 'ssh') ids.add(server.id);
    for (const server of link.settings) if (server.tool !== 'ssh') ids.add(server.id);
    return [...ids];
  }

  async refreshAccountMonitor(accountId: string): Promise<{ servers: MonitorServer[]; error?: string } | undefined> {
    const link = this.links.get(accountId);
    if (!link?.account) return undefined;
    const requestedAt = Date.now();
    if (link.monitor) await link.monitor;
    if (this.links.get(accountId) !== link) return undefined;
    if (!link.monitoredAt || link.monitoredAt < requestedAt) {
      await this.pollLink(link, 0);
    }
    if (this.links.get(accountId) !== link) return undefined;
    return { servers: link.snapshot, error: link.error };
  }

  async monitor(accountsOnly = false, maxAgeMs = 0) {
    const links = this.scope(accountsOnly);
    await Promise.all(links.map((link) => this.pollLink(link, maxAgeMs)));
    const current = links.filter((link) => this.links.get(link.peer.id) === link);
    const gateways: GatewayStatus[] = current.filter((link) => !link.account).map(({ peer, error }) => ({ ...publicGateway(peer), error }));
    const servers: MonitorServer[] = current.flatMap((link) => {
      const { snapshot, peer, error } = link;
      if (link.account) {
        // The account Gate's own local account row is replaced by the parent's SSH account.
        return snapshot.filter((server) => server.tool !== 'ssh').map((server) => asAccount(link, {
          ...server, ...(error ? { state: 'error' as const, errorCode: undefined, error: `${peer.name}: ${error}` } : {}),
        }));
      }
      return snapshot.map((server) => ({
        ...server, id: qualified(peer, server.id), gatewayId: peer.id, gatewayName: peer.name,
        ...(error ? { state: 'error' as const, errorCode: undefined, error: undefined } : {}),
      }));
    });
    return { servers, gateways };
  }

  async servers(accountsOnly = false) {
    const links = this.scope(accountsOnly);
    await Promise.all(links.map(async (link) => {
      try {
        const servers = await peerJson<PublicServer[]>(link.peer, '/api/servers?local=1');
        if (Array.isArray(servers)) link.settings = servers.filter((server) => typeof server?.id === 'string' && identifier.test(server.id));
      } catch { /* Preserve settings while the peer is unavailable. */ }
    }));
    return links.filter((link) => this.links.get(link.peer.id) === link).flatMap((link) => {
      const { settings, peer } = link;
      if (link.account) return settings.filter((server) => server.tool !== 'ssh').map((server) => asAccount(link, server));
      return settings.map((server) => ({ ...server, id: qualified(peer, server.id), gatewayId: peer.id,
        sshAccountId: server.sshAccountId ? qualified(peer, server.sshAccountId) : undefined }));
    });
  }

  async schedules(accountsOnly = false) {
    const responses = await Promise.all(this.scope(accountsOnly).map(async (link) => {
      const { peer } = link;
      try {
        const { schedules, unavailable = [] } = await peerJson<{ schedules: ScheduledPrompt[]; unavailable?: string[] }>(
          peer, '/api/schedules?local=1');
        return {
          link, peer, schedules: schedules.filter((schedule) => identifier.test(schedule.serverId)),
          unavailable: Array.isArray(unavailable) && unavailable.every((name) => typeof name === 'string' && name.trim())
            ? unavailable.map((name) => `${name} · ${peer.name}`) : [peer.name],
        };
      } catch { return { link, peer, schedules: [], unavailable: [peer.name] }; }
    }));
    const current = responses.filter(({ peer }) => this.links.get(peer.id)?.peer === peer);
    return {
      schedules: current.flatMap(({ link, schedules }) => schedules.map((schedule) => ({
        ...schedule, serverId: linkId(link, schedule.serverId),
      }))),
      unavailable: [...new Set(current.flatMap(({ unavailable }) => unavailable))],
    };
  }

  private async save(body: Record<string, unknown>, id?: string) {
    const existing = id ? this.links.get(id) : undefined;
    const current = existing?.account ? undefined : existing?.peer;
    if (id && !current) throw new Error('Gate connection not found.');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) throw new Error('Enter a name of up to 80 characters.');
    const url = gatewayUrl(body.url);
    const token = body.token === '' || body.token === undefined ? current?.token : body.token;
    if (!validToken(token)) throw new Error('Enter the remote Gate access token.');
    const remote = await peerJson<{ protocol: number; instanceId: string }>({ url, token }, '/api/gate');
    if (remote?.protocol !== protocol || typeof remote.instanceId !== 'string' || !identifier.test(remote.instanceId)) {
      throw new Error('The remote service must support Gate connections.');
    }
    if (remote.instanceId === this.db.instanceId) throw new Error('This Gate already appears in the panel.');
    if (current && remote.instanceId !== current.instanceId) throw new Error('This address belongs to a different Gate. Add a new connection.');
    if (id && this.links.get(id)?.peer !== current) throw new Error('Gate connection changed. Try again.');
    if ([...this.links.values()].some(({ peer }) => peer.id !== id && (peer.url === url || peer.instanceId === remote.instanceId))) {
      throw new Error('This Gate is already connected.');
    }
    const peer = { id: id ?? randomUUID(), name, url, instanceId: remote.instanceId, token };
    this.db.saveGateway(peer);
    this.disconnect(peer.id);
    this.connect(peer);
    return publicGateway(peer);
  }

  private forward(family: 'servers' | 'ssh/accounts' | 'teams'): RequestHandler {
    return async (req, res, next) => {
      const id = String(req.params.id);
      if (family === 'servers' && /^\/(usage|ai-tools)\/?$/i.test(req.path)) res.set('Cache-Control', 'no-store');
      // Teams live on their owning Gate, never on account Gates. Only route
      // explicitly qualified checked updates to a direct peer.
      if (family === 'teams') {
        if (!id.includes('~') || req.body?.handbookBefore === undefined) { next(); return; }
        res.set('Cache-Control', 'no-store');
      }
      let owner;
      try {
        owner = family === 'teams' ? this.owner(id) : await this.ownerAfterRefresh(id);
        // Tool installation and inventory for an SSH account run on its account Gate.
        if (!owner && family === 'servers' && /^\/ai-tools(?:[/?]|$)/.test(req.url)) owner = this.accountOwner(id);
      } catch (error) { res.status(404).json({ error: (error as Error).message }); return; }
      if (!owner) { next(); return; }
      const { link, localId } = owner;
      const prefix = `/api/${family}/${localId}`;
      const target = new URL(link.peer.url + prefix + (family === 'teams' ? '/checked' : req.url));
      if (target.pathname !== prefix && !target.pathname.startsWith(prefix + '/')) {
        res.status(400).json({ error: 'Invalid remote request.' }); return;
      }
      const body = ['GET', 'HEAD'].includes(req.method) || req.body === undefined ? undefined : JSON.stringify(req.body);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${link.peer.token}`,
        'Content-Type': 'application/json',
        ...(req.method === 'GET' && req.headers['if-none-match']
          ? { 'If-None-Match': String(req.headers['if-none-match']), 'Cache-Control': 'max-age=0' } : {}),
        // Pass through gzip directly to avoid decompressing and re-compressing relayed payloads on the parent Gate.
        ...(req.method === 'GET' && typeof req.headers['accept-encoding'] === 'string' && /\bgzip\b/i.test(req.headers['accept-encoding'])
          ? { 'Accept-Encoding': 'gzip' } : { 'Accept-Encoding': 'identity' }),
        ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
      };
      const isRead = req.method === 'GET' || req.method === 'HEAD';
      const transport = target.protocol === 'https:' ? https : http;
      const pooledAgent = target.protocol === 'https:' ? this.httpsAgent : this.httpAgent;
      let activeReq: http.ClientRequest | undefined;
      const cancel = () => { if (!res.writableEnded) activeReq?.destroy(); };
      const timeout = setTimeout(() => activeReq?.destroy(), 90_000);
      res.once('close', cancel);
      const sendUpstream = (usePool: boolean) => new Promise<http.IncomingMessage>((resolve, reject) => {
        // Use a fresh connection for writes so a half-closed keep-alive socket cannot interrupt a non-idempotent request.
        const upstreamReq = transport.request(target, { method: req.method, headers, agent: usePool ? pooledAgent : false });
        upstreamReq.setNoDelay(true);
        activeReq = upstreamReq;
        upstreamReq.once('response', resolve);
        upstreamReq.once('error', reject);
        if (body !== undefined) upstreamReq.end(body); else upstreamReq.end();
      });
      try {
        let upstream: http.IncomingMessage;
        try {
          upstream = await sendUpstream(isRead);
        } catch (error) {
          // Idempotent reads retry once on a fresh socket if a pooled keep-alive connection was closed by the peer.
          if (!isRead || res.destroyed) throw error;
          upstream = await sendUpstream(false);
        }
        const status = upstream.statusCode ?? 502;
        if (status === 401 || status === 403) {
          upstream.resume();
          res.status(502).json({ error: `${link.peer.name} rejected its access token.` }); return;
        }
        if (status >= 300 && status < 400 && status !== 304) {
          upstream.resume();
          throw new Error('Unexpected redirect');
        }
        if (family === 'teams' && status === 404) {
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of upstream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (total < 4096) { chunks.push(buf); total += buf.length; }
          }
          let message: unknown;
          try { message = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown } | null)?.error; } catch { /* Legacy HTML 404. */ }
          res.status(404).json({
            error: message === 'Team not found.'
              ? 'Team not found.'
              : `${link.peer.name} is running an older Gate that does not support safe handbook updates. Upgrade ${link.peer.name} to save changes.`,
          });
          return;
        }
        // Keep proxy credentials and cookies out of the browser. File navigations remain inert on this origin.
        for (const header of ['allow', 'content-type', 'content-length', 'content-disposition', 'etag', 'content-encoding', 'vary']) {
          const value = upstream.headers[header];
          if (typeof value === 'string' && value) res.set(header, value);
        }
        res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" });
        res.status(status);
        if (status === 204 || status === 304 || req.method === 'HEAD') {
          upstream.resume();
          res.end();
        } else {
          await pipeline(upstream, res);
        }
      } catch {
        if (res.headersSent) res.destroy();
        else if (!res.destroyed) res.status(502).json({ error: `Could not reach ${link.peer.name}. Check the session before retrying.` });
      } finally { clearTimeout(timeout); res.off('close', cancel); }
    };
  }

  private update: RequestHandler = async (req, res) => {
    const link = this.links.get(String(req.params.id));
    const peer = link?.account ? undefined : link?.peer;
    if (!peer) { res.status(404).json({ error: 'Gate connection not found.' }); return; }
    const write = req.method === 'POST';
    const action = req.body?.action;
    if (write && action !== 'check' && action !== 'install') {
      res.status(400).json({ error: 'Invalid update action.' }); return;
    }
    try {
      if (write) {
        const result = await peerJson<{ accepted: boolean }>(peer, '/api/update', { action });
        if (result?.accepted !== true) throw new Error('The peer did not acknowledge the update request.');
        res.status(202).json({ accepted: true });
      } else {
        const status = await peerJson<GateUpdateStatus | null>(peer, '/api/update');
        if (status === null) { res.json(null); return; }
        const { version, latestVersion, phase, error } = status;
        if (typeof version !== 'string' || (latestVersion !== null && typeof latestVersion !== 'string') ||
            !['idle', 'checking', 'installing', 'waiting', 'restarting', 'failed'].includes(phase)) {
          throw new Error('Invalid Gate update status.');
        }
        res.json({ version, latestVersion, phase, error: typeof error === 'string' ? error.replaceAll(peer.token, '[redacted]') : undefined });
      }
    } catch (error) {
      if (error instanceof PeerApiError && error.status === 404) {
        if (write) res.status(409).json({ error: 'This Gate does not support web updates.' });
        else res.json(null);
      } else if (error instanceof PeerApiError && error.status === 409) {
        res.status(409).json({ error: 'This Gate declined the request. Check its update status again.' });
      } else {
        const message = (error as Error).message;
        res.status(502).json({ error: write ? `${message} Check the update status before retrying.` : message });
      }
    }
  };

  router() {
    const router = Router();
    router.get('/gate', (_req, res) => {
      if (process.env.GATE_ACCOUNT === '1') {
        const release = accountRelease();
        res.json({ protocol, instanceId: this.db.instanceId, pid: process.pid, ...(release ? { release } : {}) });
        return;
      }
      res.json({ protocol, instanceId: this.db.instanceId });
    });
    router.get('/gateways', (_req, res) => res.json(this.peers().map(({ peer }) => publicGateway(peer))));
    router.get('/gateways/:id/update', this.update);
    router.post('/gateways/:id/update', this.update);
    router.post('/gateways', async (req, res) => res.status(201).json(await this.save(req.body ?? {})));
    router.put('/gateways/:id', async (req, res) => res.json(await this.save(req.body ?? {}, req.params.id)));
    router.delete('/gateways/:id', (req, res) => {
      if (this.links.get(req.params.id)?.account) { res.status(404).json({ error: 'Gate connection not found.' }); return; }
      this.db.deleteGateway(req.params.id);
      this.disconnect(req.params.id);
      res.sendStatus(204);
    });
    router.use('/servers/:id', this.forward('servers'));
    router.use('/ssh/accounts/:id', this.forward('ssh/accounts'));
    router.put('/teams/:id', this.forward('teams'));
    return router;
  }
}
