import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Request, Response } from 'express';
import type { Database } from '../db.js';
import type { AgentService } from '../agents/service.js';
import type { Gateways } from '../gateways.js';
import type { ToolManager } from '../agents/installer.js';
import type { AccountGates } from '../account/manager.js';
import type { sshHosts } from '../ssh-config.js';
import type { discoverTools } from '../agents/discovery.js';
import type { ScheduleSettings } from '../types.js';

export interface RouteContext {
  db: Database;
  agents: AgentService;
  hosts: typeof sshHosts;
  discover: typeof discoverTools;
  gateways?: Gateways;
  manager: ToolManager;
  accounts?: Pick<AccountGates, 'status' | 'version'> & { reconcile?: () => void };
  sync: () => void;
}

export function text(value: unknown, name: string, max = 200_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`Invalid ${name}`);
  return value.trim();
}

export function isSessionKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 8192) return false;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 2 && parts.every(part =>
      typeof part === 'string' && part.length > 0 && !part.includes('\0')) && JSON.stringify(parts) === key;
  } catch { return false; }
}

export function filePath(value: unknown): string {
  // Preserve whitespace in filenames; SFTP paths are not shell commands.
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error('Invalid file path');
  return value;
}

export function scheduleSettings(body: Record<string, unknown>): ScheduleSettings {
  const cwd = filePath(body.cwd);
  if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
  const prompt = text(body.prompt, 'prompt');
  if (prompt.startsWith('!')) throw new Error('Scheduled prompts must be sent to the AI. Enter a prompt without the shell prefix.');
  const timeZone = text(body.timeZone, 'time zone', 128);
  try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { throw new Error('Choose a valid time zone.'); }
  const { intervalSeconds, time, weekday } = body;
  if (intervalSeconds !== undefined && intervalSeconds !== null) {
    if (typeof intervalSeconds !== 'number' || !Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 ||
        Date.now() + intervalSeconds * 1000 > 8.64e15) throw new Error('Choose a valid interval of at least one second.');
    return { cwd, prompt, time: '00:00', timeZone, weekday: null, intervalSeconds };
  }
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Choose a valid time.');
  if (weekday !== null && (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new Error('Choose every day or a day of the week.');
  }
  return { cwd, prompt, time, timeZone, weekday };
}

export function fastHash(payload: string) {
  const bun = (globalThis as { Bun?: { hash(input: string): number | bigint } }).Bun;
  return bun ? bun.hash(payload).toString(36) : createHash('sha1').update(payload).digest('base64url').slice(0, 16);
}

export function fastEtag(payload: string) {
  return `W/"${payload.length.toString(16)}-${fastHash(payload)}"`;
}

export function sendCachedJson(req: Request, res: Response, entry: { json: string; etag: string; gzip?: Buffer }) {
  res.set('ETag', entry.etag);
  const inm = req.headers['if-none-match'];
  if (inm === entry.etag || (typeof inm === 'string' && inm.includes(entry.etag))) {
    res.status(304).end();
    return;
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.vary('Accept-Encoding');
  if (entry.json.length >= 4096 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) {
    entry.gzip ??= gzipSync(Buffer.from(entry.json), { level: 1 });
    res.set('Content-Encoding', 'gzip');
    res.end(entry.gzip);
    return;
  }
  res.end(entry.json);
}
