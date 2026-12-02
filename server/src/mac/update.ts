import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSsh, execRemote, quote } from '../ssh.js';
import type { Server } from '../types.js';
import { desktopWire, label, upload } from './deploy.js';

interface Health { protocol: number; build?: string; version?: string }
const updating = new Set<string>();

function deploymentSocket(account: Server) {
  const socket = account.desktopSocket;
  if (!socket || !posix.isAbsolute(socket) || !socket.endsWith('/.gate/desktop-v1/gate.sock')) throw new Error('Invalid desktop deployment.');
  return socket;
}

export async function desktopVersion(account: Server) {
  const socket = deploymentSocket(account);
  const ssh = await connectSsh(account, AbortSignal.timeout(8_000));
  try {
    const wire = await desktopWire(ssh, socket);
    const health = await wire.request<Health>('health', {}, 2_000);
    if (health.protocol !== 1) throw new Error('Unsupported desktop Gate protocol.');
    return {
      version: typeof health.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(health.version) ? health.version : undefined,
      build: typeof health.build === 'string' && /^[a-f0-9]{64}$/.test(health.build) ? health.build : undefined,
    };
  } finally { ssh.end(); }
}

// Desktop children run the bundle shipped with the parent, independent of its npm updater.
export async function updateDesktop(account: Server, confirmLegacyRestart: boolean) {
  const socket = deploymentSocket(account);
  if (updating.has(account.id)) throw new Error('An update is already running for this Mac.');
  updating.add(account.id);
  try {
    const bundle = await readFile(new URL('../../dist/mac/child.cjs', import.meta.url));
    const build = createHash('sha256').update(bundle).digest('hex');
    const root = posix.dirname(socket);
    const entry = posix.join(root, 'gate.cjs');
    const candidate = entry + '.' + randomUUID() + '.cjs';
    const backup = candidate + '.previous';
    const ssh = await connectSsh(account, AbortSignal.timeout(90_000));
    let uploading = false;
    const restart = `launchctl kickstart -k "gui/$(id -u)/${label}"`;
    const ping = async () => {
      const wire = await desktopWire(ssh, socket);
      try { return await wire.request<Health>('health', {}, 2000); } finally { wire.close(); }
    };
    try {
      const wire = await desktopWire(ssh, socket);
      // Keep this channel open until launchd stops the process or SSH closes on failure.
      const health = await wire.request<Health>('health', {}, 3000);
      if (health.protocol !== 1) throw new Error('Unsupported desktop Gate protocol.');
      if (health.build === build) return 'current' as const;
      if (!health.build && !confirmLegacyRestart) return 'confirm' as const;
      uploading = true;
      await upload(ssh, candidate, bundle);
      const plist = posix.join(root, '../../Library/LaunchAgents', label + '.plist');
      const node = await execRemote(ssh, `/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' ${quote(plist)}`);
      await execRemote(ssh, `${quote(node)} --check ${quote(candidate)}`);
      if (health.build) await wire.request('prepareUpdate', {}, 3000);
      await execRemote(ssh, `ln ${quote(entry)} ${quote(backup)} && mv -f ${quote(candidate)} ${quote(entry)}`);
      try {
        await execRemote(ssh, restart);
        for (let attempt = 0; attempt < 30; attempt++) {
          if ((await ping().catch(() => undefined))?.build === build) {
            await execRemote(ssh, 'rm -f ' + quote(backup)).catch(() => {});
            return 'updated' as const;
          }
          await delay(500);
        }
        throw new Error('The updated Mac desktop Gate did not become ready.');
      } catch (error) {
        await execRemote(ssh, `mv -f ${quote(backup)} ${quote(entry)} && ${restart}`);
        throw error;
      }
    } finally {
      if (uploading) await execRemote(ssh, 'rm -f ' + quote(candidate)).catch(() => {});
      ssh.end();
    }
  } finally { updating.delete(account.id); }
}
