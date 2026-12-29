import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import { Router } from 'express';
import type { Database } from './db.js';
import type { AgentService } from './agents/service.js';
import type { Gateways } from './gateways.js';
import type { MonitorServer, TeamMessage } from './types.js';
import type { TaskNotice } from './teams/store.js';
import { reportToAmend } from './teams/protocol.js';
import { visibleSessions } from './visibility.js';
import { log } from './logger.js';

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  defaultEnvironment: 'production' | 'sandbox';
}

interface ApnsDevice {
  deviceId: string;
  deviceToken?: string;
  liveActivityToken?: string;
  pushToStartToken?: string;
  environment: 'production' | 'sandbox';
  accentName: string;
  isChinese: boolean;
  notifyCompleted: boolean;
  notifyAttention: boolean;
  sound: boolean;
  liveActivityEnabled: boolean;
  updatedAt: number;
}

interface ActivitySessionItem {
  teamId?: string;
  members?: number;
  serverId: string;
  threadId: string;
  name: string;
  serverName: string;
  tool: string;
  status: string;
  reason?: string;
}

interface ActivityState {
  totalCount: number;
  runningCount: number;
  attentionCount: number;
  items: ActivitySessionItem[];
  accentName: string;
  isChinese: boolean;
}

interface SessionSnap {
  state: string;
  attention: string;
}

type PendingTeamNotice = TaskNotice & { tokens: Set<string>; awaitingRevision?: boolean };

const HEX_TOKEN = /^[0-9a-fA-F]{32,512}$/;
const DEVICE_ID = /^[A-Za-z0-9._-]{4,128}$/;

function preview(text: string, limit: number) {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
}

function teamResult(question: TeamMessage | undefined, chinese: boolean) {
  if (!question) return { kind: 'team-done', text: chinese ? '任务已完成。' : 'Task completed.' };
  const { deliveryId, mergeId, blocked, hire, budget } = question.payload;
  if (deliveryId || mergeId || blocked) {
    return { kind: 'team-failed', text: chinese ? '任务遇到问题，需要你处理。' : 'Work is blocked and needs your attention.' };
  }
  const text = hire ? (chinese ? `同意 @${hire.handle} 成为长期成员吗？` : `Approve @${hire.handle} as a permanent member?`)
    : budget ? (chinese ? '已达到回合上限，要继续吗？' : 'Turn limit reached. Continue?')
      : (chinese ? '等你决定：' : 'Needs your decision: ') + question.text;
  return { kind: 'team-question', text: preview(text, 120) };
}

export function loadApnsConfig(): ApnsConfig | undefined {
  const keyPath = process.env.GATE_APNS_KEY_PATH?.trim();
  const keyId = process.env.GATE_APNS_KEY_ID?.trim();
  const teamId = process.env.GATE_APNS_TEAM_ID?.trim();
  if (!keyPath || !keyId || !teamId) return undefined;
  if (!fs.existsSync(keyPath)) {
    log.warn('APNs key file not found; push disabled', { keyPath });
    return undefined;
  }
  return {
    keyPath,
    keyId,
    teamId,
    bundleId: process.env.GATE_APNS_BUNDLE_ID?.trim() || 'com.marukohe.gate.client',
    defaultEnvironment: process.env.GATE_APNS_SANDBOX === '1' ? 'sandbox' : 'production',
  };
}

class ApnsSender {
  private readonly key: Buffer;
  private cachedJwt?: { token: string; issuedAt: number };
  private readonly clients = new Map<'production' | 'sandbox', http2.ClientHttp2Session>();

  constructor(private readonly config: ApnsConfig) {
    this.key = fs.readFileSync(config.keyPath);
  }

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    // Reuse JWT for 45 minutes (Apple allows up to 60 min and rejects frequent regeneration).
    if (this.cachedJwt && now - this.cachedJwt.issuedAt < 45 * 60) {
      return this.cachedJwt.token;
    }
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: this.config.keyId })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ iss: this.config.teamId, iat: now })).toString('base64url');
    const sig = crypto
      .sign('sha256', Buffer.from(`${header}.${claims}`), { key: this.key, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
    const token = `${header}.${claims}.${sig}`;
    this.cachedJwt = { token, issuedAt: now };
    return token;
  }

  private session(env: 'production' | 'sandbox'): http2.ClientHttp2Session {
    const existing = this.clients.get(env);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const host = env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const client = http2.connect(host);
    client.on('error', () => {
      if (this.clients.get(env) === client) this.clients.delete(env);
      client.destroy();
    });
    client.on('close', () => {
      if (this.clients.get(env) === client) this.clients.delete(env);
    });
    client.unref();
    this.clients.set(env, client);
    return client;
  }

  async send(
    env: 'production' | 'sandbox',
    deviceToken: string,
    headers: Record<string, string>,
    payload: object,
  ): Promise<{ status: number; reason?: string }> {
    const client = this.session(env);
    const body = JSON.stringify(payload);
    return new Promise((resolve) => {
      let settled = false;
      const done = (result: { status: number; reason?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { req.close(); } catch { /* ignore */ }
        done({ status: 0, reason: 'Timeout' });
      }, 10_000);
      timer.unref();

      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${this.jwt()}`,
        'content-type': 'application/json',
        ...headers,
      });
      let status = 0;
      let raw = '';
      req.on('response', (resHeaders) => {
        status = Number(resHeaders[':status'] ?? 0);
      });
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let reason: string | undefined;
        if (raw) {
          try { reason = (JSON.parse(raw) as { reason?: string }).reason; } catch { reason = raw.slice(0, 120); }
        }
        done({ status, reason });
      });
      req.on('error', (err) => {
        done({ status: 0, reason: err.message });
      });
      req.end(body);
    });
  }

  close() {
    for (const client of this.clients.values()) {
      try { client.close(); } catch { /* ignore */ }
    }
    this.clients.clear();
  }
}

export class ApnsPushService {
  private readonly config?: ApnsConfig;
  private readonly sender?: ApnsSender;
  private readonly storeFile: string;
  private readonly devices = new Map<string, ApnsDevice>();
  private readonly lastLiveState = new Map<string, string>();
  private readonly lastSessionSnaps = new Map<string, SessionSnap>();
  private readonly teamNotices = new Map<string, PendingTeamNotice>();
  private teamTimer?: NodeJS.Timeout;
  private seedTimer?: NodeJS.Timeout;
  private hasSeeded = false;
  private lastActiveCount = 0;
  private debounceTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private evaluating = false;
  private pendingEval = false;

  constructor(
    dataDir: string,
    private readonly db: Database,
    private readonly agents: AgentService,
    private readonly gateways: Gateways,
  ) {
    this.storeFile = path.join(dataDir, 'apns-devices.json');
    this.config = loadApnsConfig();
    if (this.config) {
      this.sender = new ApnsSender(this.config);
      this.loadDevices();
      this.watchTeams();
      log.info('APNs push enabled', { bundleId: this.config.bundleId, devices: this.devices.size });
    }
  }

  get enabled(): boolean {
    return Boolean(this.sender && this.config);
  }

  private loadDevices() {
    try {
      if (!fs.existsSync(this.storeFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.storeFile, 'utf8')) as ApnsDevice[];
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (item && typeof item.deviceId === 'string' && DEVICE_ID.test(item.deviceId)) {
          this.devices.set(item.deviceId, item);
        }
      }
    } catch (error) {
      log.warn('Failed to load APNs devices', { error: (error as Error).message });
    }
  }

  private saveDevices() {
    this.watchTeams();
    try {
      const tmp = `${this.storeFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.devices.values()], null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.storeFile);
    } catch (error) {
      log.warn('Failed to persist APNs devices', { error: (error as Error).message });
    }
  }

  router(): Router {
    const r = Router();
    r.get('/push/status', (_req, res) => {
      res.json({ enabled: this.enabled, devices: this.devices.size });
    });

    r.put('/push/device', (req, res) => {
      if (!this.enabled || !this.config) {
        return res.status(503).json({ error: 'APNs push is not configured on this Gate server.' });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
      if (!DEVICE_ID.test(deviceId)) {
        return res.status(400).json({ error: 'Invalid deviceId' });
      }
      const existing = this.devices.get(deviceId);
      const parseToken = (key: 'deviceToken' | 'liveActivityToken' | 'pushToStartToken'): string | undefined => {
        if (!(key in body)) return existing?.[key];
        const v = body[key];
        if (v === null || v === '') return undefined;
        if (typeof v !== 'string' || !HEX_TOKEN.test(v.trim())) {
          throw new Error(`Invalid ${key}`);
        }
        return v.trim().toLowerCase();
      };

      const prevLiveToken = existing?.liveActivityToken;
      const next: ApnsDevice = {
        deviceId,
        deviceToken: parseToken('deviceToken'),
        liveActivityToken: parseToken('liveActivityToken'),
        pushToStartToken: parseToken('pushToStartToken'),
        environment: body.environment === 'sandbox' ? 'sandbox'
          : body.environment === 'production' ? 'production'
          : (existing?.environment ?? this.config.defaultEnvironment),
        accentName: typeof body.accentName === 'string' && body.accentName.length <= 32
          ? body.accentName : (existing?.accentName ?? 'cobalt'),
        isChinese: typeof body.isChinese === 'boolean' ? body.isChinese : (existing?.isChinese ?? false),
        notifyCompleted: typeof body.notifyCompleted === 'boolean' ? body.notifyCompleted : (existing?.notifyCompleted ?? true),
        notifyAttention: typeof body.notifyAttention === 'boolean' ? body.notifyAttention : (existing?.notifyAttention ?? true),
        sound: typeof body.sound === 'boolean' ? body.sound : (existing?.sound ?? true),
        liveActivityEnabled: typeof body.liveActivityEnabled === 'boolean' ? body.liveActivityEnabled : (existing?.liveActivityEnabled ?? true),
        updatedAt: Date.now(),
      };
      if (next.liveActivityToken && next.liveActivityToken !== prevLiveToken) {
        this.lastLiveState.delete(deviceId);
      }
      this.devices.set(deviceId, next);
      this.saveDevices();
      res.json({ ok: true, enabled: true });
    });

    r.delete('/push/device/:deviceId', (req, res) => {
      const id = req.params.deviceId;
      this.devices.delete(id);
      this.lastLiveState.delete(id);
      this.saveDevices();
      res.sendStatus(204);
    });

    return r;
  }

  start() {
    if (!this.enabled) return;
    // Seed initial state shortly after startup so boot never triggers false notifications.
    this.seedTimer = setTimeout(() => {
      if (this.devices.size > 0) void this.evaluate();
    }, 2_000).unref();
    this.pollTimer = setInterval(() => {
      if (this.devices.size > 0) void this.evaluate();
    }, 4_000);
    this.pollTimer.unref();
  }

  notifyEvent() {
    if (!this.enabled || this.devices.size === 0) return;
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.evaluate();
    }, 600);
    this.debounceTimer.unref();
  }

  stop() {
    if (this.seedTimer) clearTimeout(this.seedTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.unwatchTeams();
    this.sender?.close();
  }

  private unwatchTeams() {
    this.db.teams.onTaskNotice(undefined);
    if (this.teamTimer) clearTimeout(this.teamTimer);
    this.teamTimer = undefined;
    this.teamNotices.clear();
  }

  private watchTeams() {
    if (!this.enabled || ![...this.devices.values()].some(device => device.deviceToken)) return this.unwatchTeams();
    // A device starts with the next committed change. Never scan history or
    // reconstruct events from the monitor, including after a process restart.
    this.db.teams.onTaskNotice(event => {
      const tokens = new Set<string>();
      for (const device of this.devices.values()) {
        if (device.deviceToken && (event.questionId === undefined ? device.notifyCompleted : device.notifyAttention)) {
          tokens.add(device.deviceToken);
        }
      }
      if (!tokens.size) return;
      this.teamNotices.set(event.questionId === undefined ? event.taskId : `q:${event.questionId}`, { ...event, tokens });
      this.teamTimer ??= setTimeout(() => {
        this.teamTimer = undefined;
        this.flushTeamNotices();
      }, 600).unref();
    });
  }

  private flushTeamNotices() {
    for (const [key, notice] of this.teamNotices) {
      try {
        if (this.sendTeamNotice(notice) === 'wait') continue;
      } catch (error) { log.warn('APNs team evaluation error', { error: (error as Error).message }); }
      this.teamNotices.delete(key);
    }
  }

  private sendTeamNotice(notice: PendingTeamNotice) {
    const { taskId, questionId, tokens } = notice;
    if (!this.sender || !this.config) return;
    const store = this.db.teams;
    const task = store.task(taskId);
    if (!task || task.phase === 'cancelled') return;
    const question = questionId === undefined ? undefined : store.message(questionId);
    if (questionId === undefined) {
      if (task.phase !== 'done') {
        // The original completion may still be in the debounce window when a
        // late start arrives. Its revision won't enqueue a second notification.
        notice.awaitingRevision ??= !!reportToAmend(store.taskMessages(taskId));
        return notice.awaitingRevision ? 'wait' : undefined;
      }
    } else {
      if (!question?.payload.open || question.taskId !== taskId) return;
      if (question.from !== 'gate' && store.member(question.from)?.role !== 'lead') return;
    }
    const team = store.team(task.teamId);
    if (!team) return;
    const title = preview(team.name, 64);
    const taskName = preview(task.title, 64);
    for (const device of this.devices.values()) {
      const token = device.deviceToken;
      if (!token || !(question ? device.notifyAttention : device.notifyCompleted) || !tokens.delete(token)) continue;
      const { kind, text } = teamResult(question, device.isChinese);
      const body = `${taskName} · ${text}`;
      // Dispatch independently. A slow or rejected push must not delay the
      // team, another device, or the ordinary session / Live Activity poll.
      void this.sender.send(device.environment, token, {
        'apns-push-type': 'alert',
        'apns-topic': this.config.bundleId,
        'apns-priority': '10',
      }, {
        aps: {
          alert: { title, body },
          ...(device.sound ? { sound: 'default' } : {}),
          'thread-id': `team:${team.id}`,
          'interruption-level': question ? 'time-sensitive' : 'active',
        },
        teamId: team.id, taskId, kind,
      }).then(({ status, reason }) => {
        if (status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered') {
          const current = this.devices.get(device.deviceId);
          if (current?.deviceToken === token) {
            current.deviceToken = undefined;
            this.saveDevices();
          }
        } else if (status !== 200) log.warn('APNs team alert failed', { status, reason });
      }).catch(error => log.warn('APNs team alert failed', { error: (error as Error).message }));
    }
  }

  private async collectServers(): Promise<MonitorServer[]> {
    const localSnapshot = this.agents.monitor();
    const localServers: MonitorServer[] = localSnapshot.servers.map((server) => {
      const { settings: visibility, archivedIds } = this.db.cachedVisibility(server.id);
      const names = this.db.sessionDisplayNames(server.id);
      const visible = visibleSessions(server.sessions, visibility, archivedIds);
      const sessions = names?.size ? visible.map((session) => {
        const name = names.get(session.id);
        return name === undefined ? session : { ...session, name };
      }) : visible;
      return { ...server, sessions };
    });
    const remote = await this.gateways.monitor(false);
    return [...localServers, ...(remote?.servers ?? [])];
  }

  private buildHostNames(servers: MonitorServer[]): Map<string, string> {
    const byEndpoint = new Map<string, { createdAt: number; name: string }>();
    for (const s of servers) {
      const key = `${s.gatewayId ?? ''}\0${s.host.trim().toLowerCase()}\0${s.port ?? 22}`;
      const createdAt = s.createdAt ?? Number.MAX_SAFE_INTEGER;
      const existing = byEndpoint.get(key);
      if (!existing || createdAt < existing.createdAt) {
        byEndpoint.set(key, { createdAt, name: s.name });
      }
    }
    const result = new Map<string, string>();
    for (const [k, v] of byEndpoint) result.set(k, v.name);
    return result;
  }

  private async evaluate() {
    if (!this.enabled || !this.sender || !this.config) return;
    if (this.evaluating) {
      this.pendingEval = true;
      return;
    }
    this.evaluating = true;
    try {
      // Revisit deferred, unsent results on the existing poll only.
      if (!this.teamTimer && this.teamNotices.size) this.flushTeamNotices();
      const allServers = await this.collectServers();
      const hostNames = this.buildHostNames(allServers);
      const connected = allServers.filter((s) => s.tool !== 'ssh' && s.state === 'connected');

      const activeItems: { updatedAt: number; item: ActivitySessionItem }[] = [];
      let runningCount = 0;
      let attentionCount = 0;

      const currentSnaps = new Map<string, SessionSnap>();
      const notices: {
        kind: 'attention' | 'completed';
        serverId: string;
        threadId: string;
        sessionName: string;
        serverName: string;
        toolName: string;
        reason?: string;
      }[] = [];

      const teamSessions = this.db.teams.sessionOwners();
      for (const server of connected) {
        const owned = teamSessions.get(server.id);
        const epKey = `${server.gatewayId ?? ''}\0${server.host.trim().toLowerCase()}\0${server.port ?? 22}`;
        const serverName = hostNames.get(epKey) ?? server.name;
        const toolName = server.toolName || server.tool || 'Codex';

        for (const session of server.sessions) {
          // Omit maintenance from live activities and from the next completion baseline.
          if (session.compacting || session.teamId || owned?.has(session.id)) continue;
          const needs = session.state === 'waiting' || session.state === 'error' || Boolean(session.attentionReason);
          const isRunning = session.state === 'running';
          const snapKey = `${server.id}\0${session.id}`;
          const nextSnap: SessionSnap = { state: session.state, attention: session.attentionReason ?? '' };
          currentSnaps.set(snapKey, nextSnap);

          if (this.hasSeeded) {
            const prev = this.lastSessionSnaps.get(snapKey);
            if (prev) {
              const prevAttention = prev.state === 'waiting' || prev.state === 'error' || Boolean(prev.attention);
              const enteredAttention = needs && (!prevAttention || (Boolean(nextSnap.attention) && nextSnap.attention !== prev.attention));
              const finishedRun = prev.state === 'running' && session.state === 'idle' && !needs;
              if (enteredAttention) {
                notices.push({
                  kind: 'attention',
                  serverId: server.id,
                  threadId: session.id,
                  sessionName: session.name,
                  serverName,
                  toolName,
                  reason: session.attentionReason,
                });
              } else if (finishedRun) {
                notices.push({
                  kind: 'completed',
                  serverId: server.id,
                  threadId: session.id,
                  sessionName: session.name,
                  serverName,
                  toolName,
                });
              }
            }
          }

          if (!needs && !isRunning) continue;
          if (needs) attentionCount += 1;
          if (isRunning) runningCount += 1;
          activeItems.push({
            updatedAt: session.updatedAt,
            item: {
              serverId: server.id,
              threadId: session.id,
              name: session.name,
              serverName,
              tool: toolName,
              status: needs ? (session.state === 'error' ? 'error' : 'waiting') : 'running',
              ...(session.attentionReason ? { reason: session.attentionReason } : {}),
            },
          });
        }
      }

      for (const team of this.db.teams.liveTeams()) {
        // Older apps require a session link. Prefer the lead, then another current member.
        const roster = this.db.teams.members(team.id);
        const target = roster.find(m => m.role === 'lead' && m.sessionId) ?? roster.find(m => m.sessionId);
        if (team.waiting) attentionCount++;
        else runningCount++;
        activeItems.push({
          updatedAt: team.updatedAt,
          item: {
            teamId: team.id, name: team.name, members: team.members, status: team.waiting ? 'waiting' : 'running',
            serverName: team.name, tool: 'team',
            serverId: target?.serverId ?? roster[0]?.serverId ?? 'team', threadId: target?.sessionId ?? team.id,
          },
        });
      }

      this.lastSessionSnaps.clear();
      for (const [k, v] of currentSnaps) this.lastSessionSnaps.set(k, v);
      // A running session can also need attention. Count it once, before limiting the card to three rows.
      const totalCount = activeItems.length;
      const justBecameActive = this.hasSeeded && this.lastActiveCount === 0 && totalCount > 0;
      this.lastActiveCount = totalCount;
      this.hasSeeded = true;

      activeItems.sort((a, b) => {
        const aNeeds = a.item.status === 'waiting' || a.item.status === 'error';
        const bNeeds = b.item.status === 'waiting' || b.item.status === 'error';
        if (aNeeds !== bNeeds) return aNeeds ? -1 : 1;
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        return a.item.name.localeCompare(b.item.name);
      });
      const topItems = activeItems.slice(0, 3).map((x) => x.item);

      let dirty = false;
      const nowSec = Math.floor(Date.now() / 1000);

      for (const device of [...this.devices.values()]) {
        // 1. Live Activity push updates / end / push-to-start
        const contentState: ActivityState = {
          totalCount,
          runningCount,
          attentionCount,
          items: topItems,
          accentName: device.accentName,
          isChinese: device.isChinese,
        };
        const stateDigest = JSON.stringify(contentState);
        const liveTopic = `${this.config.bundleId}.push-type.liveactivity`;

        if (device.liveActivityToken) {
          if (totalCount === 0) {
            const res = await this.sender.send(
              device.environment,
              device.liveActivityToken,
              {
                'apns-push-type': 'liveactivity',
                'apns-topic': liveTopic,
                'apns-priority': '10',
              },
              {
                aps: {
                  timestamp: nowSec,
                  event: 'end',
                  'dismissal-date': nowSec + 15,
                  'content-state': contentState,
                },
              },
            );
            log.info('APNs Live Activity end pushed', { deviceId: device.deviceId, status: res.status, reason: res.reason });
            if (res.status === 200 || res.status === 410 || res.reason === 'BadDeviceToken' || res.reason === 'Unregistered') {
              device.liveActivityToken = undefined;
              this.lastLiveState.delete(device.deviceId);
              dirty = true;
            }
          } else if (this.lastLiveState.get(device.deviceId) !== stateDigest) {
            const res = await this.sender.send(
              device.environment,
              device.liveActivityToken,
              {
                'apns-push-type': 'liveactivity',
                'apns-topic': liveTopic,
                'apns-priority': '10',
              },
              {
                aps: {
                  timestamp: nowSec,
                  event: 'update',
                  'stale-date': nowSec + 60 * 60,
                  'content-state': contentState,
                },
              },
            );
            if (res.status === 200) {
              this.lastLiveState.set(device.deviceId, stateDigest);
            } else if (res.status === 410 || res.reason === 'BadDeviceToken' || res.reason === 'Unregistered') {
              device.liveActivityToken = undefined;
              this.lastLiveState.delete(device.deviceId);
              dirty = true;
            }
            log.info('APNs Live Activity update pushed', { deviceId: device.deviceId, status: res.status, reason: res.reason });
          }
        } else if (justBecameActive && device.liveActivityEnabled && device.pushToStartToken) {
          const res = await this.sender.send(
            device.environment,
            device.pushToStartToken,
            {
              'apns-push-type': 'liveactivity',
              'apns-topic': liveTopic,
              'apns-priority': '10',
            },
            {
              aps: {
                timestamp: nowSec,
                event: 'start',
                'stale-date': nowSec + 60 * 60,
                'attributes-type': 'GateActivityAttributes',
                attributes: { workspaceLabel: 'Gate' },
                'content-state': contentState,
              },
            },
          );
          if (res.status === 410 || res.reason === 'BadDeviceToken' || res.reason === 'Unregistered') {
            device.pushToStartToken = undefined;
            dirty = true;
          }
          log.info('APNs Live Activity start pushed', { deviceId: device.deviceId, status: res.status, reason: res.reason });
        }

        // 2. Remote Alert Push Notifications (reliable even when iPhone is locked/5G)
        if (device.deviceToken && notices.length > 0) {
          for (const notice of notices) {
            if (notice.kind === 'attention' && !device.notifyAttention) continue;
            if (notice.kind === 'completed' && !device.notifyCompleted) continue;

            const subtitle = `${notice.serverName} · ${notice.toolName}`;
            const body = notice.kind === 'attention'
              ? (notice.reason || (device.isChinese ? '需要你的确认或回复' : 'Waiting for your input'))
              : (device.isChinese ? '已完成本次任务' : 'Finished running');
            const res = await this.sender.send(
              device.environment,
              device.deviceToken,
              {
                'apns-push-type': 'alert',
                'apns-topic': this.config.bundleId,
                'apns-priority': '10',
              },
              {
                aps: {
                  alert: {
                    title: notice.sessionName,
                    subtitle,
                    body,
                  },
                  ...(device.sound ? { sound: 'default' } : {}),
                  'thread-id': `${notice.serverId}:${notice.threadId}`,
                  'interruption-level': notice.kind === 'attention' ? 'time-sensitive' : 'active',
                },
                serverId: notice.serverId,
                threadId: notice.threadId,
              },
            );
            if (res.status === 410 || res.reason === 'BadDeviceToken' || res.reason === 'Unregistered') {
              device.deviceToken = undefined;
              dirty = true;
              break;
            }
          }
        }
      }

      if (dirty) this.saveDevices();
    } catch (error) {
      log.warn('APNs evaluation error', { error: (error as Error).message });
    } finally {
      this.evaluating = false;
      if (this.pendingEval) {
        this.pendingEval = false;
        this.notifyEvent();
      }
    }
  }
}
