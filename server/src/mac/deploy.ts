import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Client } from 'ssh2';
import { connectSsh, execRemote, quote, type ConnectionSettings } from '../ssh.js';
import { resolveTools } from '../agents/executable.js';
import { AcpRpc } from '../agents/acp/rpc.js';

export async function desktopWire(ssh: Client, path: string) {
  const channel = await new Promise<import('ssh2').ClientChannel>((resolve, reject) =>
    ssh.openssh_forwardOutStreamLocal(path, (error, stream) => error ? reject(error) : resolve(stream)));
  return new AcpRpc(channel, () => channel.close());
}

export function upload(ssh: Client, path: string, data: Buffer | string) {
  return new Promise<void>((resolve, reject) => {
    const lost = () => reject(new Error('SSH closed during desktop Gate upload.'));
    ssh.once('close', lost);
    ssh.sftp((error, sftp) => {
      if (error) { ssh.off('close', lost); reject(error); return; }
      sftp.once('error', reject);
      sftp.once('close', () => { ssh.off('close', lost); lost(); });
      sftp.writeFile(path, data, { mode: 0o600, flag: 'wx' }, (failure) => {
        if (failure) reject(failure); else resolve();
        sftp.end();
      });
    });
  });
}

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const label = 'com.marukohe.gate.desktop.v1';
export async function deployDesktop(account: ConnectionSettings) {
  const ssh = await connectSsh(account, AbortSignal.timeout(60000));
  let temps: string[] = [];
  try {
    if (await execRemote(ssh, 'uname -s') !== 'Darwin') throw new Error('Desktop deployment requires macOS.');
    const home = await execRemote(ssh, 'printf %s "$HOME"');
    if (!posix.isAbsolute(home) || /[\r\n\0]/.test(home)) throw new Error('Invalid remote home directory.');
    const root = posix.join(home, '.gate/desktop-v1');
    const socket = posix.join(root, 'gate.sock');
    if (Buffer.byteLength(socket) >= 104) throw new Error('The macOS home path is too long for a desktop Gate socket.');
    const domain = '"gui/$(id -u)"';
    await execRemote(ssh, `launchctl print ${domain} >/dev/null 2>&1 || { echo 'Sign in to the Mac desktop with this SSH account, then retry.' >&2; exit 1; }`);
    const healthy = async () => {
      const wire = await desktopWire(ssh, socket);
      try { return (await wire.request('health', {}, 3000)).protocol === 1; } finally { wire.close(); }
    };
    if (await healthy().catch(() => false)) return socket;
    const node = (await resolveTools(ssh, ['node'])).get('node');
    if (!node) throw new Error('Install Node.js 20 or later for this Mac user, then retry.');
    await execRemote(ssh, `${quote(node.file)} -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo 'Install Node.js 20 or later on the Mac, then retry.' >&2; exit 1; }`);
    const entry = posix.join(root, 'gate.cjs');
    const agents = posix.join(home, 'Library/LaunchAgents');
    const plist = posix.join(agents, label + '.plist');
    const suffix = '.' + randomUUID();
    temps = [entry + suffix, plist + suffix];
    // Use the artifact shipped by the parent so unreleased changes work offline too.
    const bundle = await readFile(new URL('../../dist/mac/child.cjs', import.meta.url));
    await execRemote(ssh, `umask 077 && mkdir -p ${quote(root)} ${quote(agents)} && chmod 700 ${quote(root)}`);
    await upload(ssh, temps[0], bundle);
    await upload(ssh, temps[1], `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[node.file, entry, socket].map((s) => '<string>' + xml(s) + '</string>').join('')}</array>
<key>WorkingDirectory</key><string>${xml(home)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>`);
    await execRemote(ssh, `plutil -lint ${quote(temps[1])} >/dev/null && mv ${quote(temps[0])} ${quote(entry)} && mv ${quote(temps[1])} ${quote(plist)} &&
      (launchctl bootstrap ${domain} ${quote(plist)} || launchctl print ${domain}/${label} >/dev/null)`);
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await healthy().catch(() => false)) return socket;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('Desktop Gate did not respond. Check Node.js and SSH Unix socket forwarding on the Mac, then retry.');
  } finally {
    if (temps.length) await execRemote(ssh, 'rm -f ' + temps.map(quote).join(' ')).catch(() => {});
    ssh.end();
  }
}
