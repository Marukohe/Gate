import { posix } from 'node:path';
import { connectSsh, execRemote, projectPathsCommand, quote, runShell, type ConnectionSettings } from '../../ssh.js';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile } from '../../session-files.js';
import { resolveTool, toolCommand, toolShell } from '../executable.js';
import { AcpRpc, initializeAcp } from './rpc.js';
export { AcpRpc, type AcpMessage, type OpenTerminal } from './rpc.js';
export type AcpConnector = (settings: ConnectionSettings, signal: AbortSignal) => Promise<AcpRpc>;

export async function connectAcp(settings: ConnectionSettings, signal: AbortSignal,
  launch: { executable: string; args: string[]; name: string; runtime?: string }): Promise<AcpRpc> {
  const ssh = await connectSsh(settings, signal);
  try {
    const executable = await resolveTool(ssh, settings.executablePath || launch.executable, launch.runtime);
    const stream = await new Promise<import('ssh2').ClientChannel>((resolve, reject) => {
      ssh.exec(toolCommand(executable, launch.args), (error, stream) => error ? reject(error) : resolve(stream));
    });
    // Drain diagnostic output without returning logs or authentication data to browsers.
    stream.stderr.resume();
    const rpc = new AcpRpc(stream, () => { stream.end(); ssh.end(); }, async (directories) => {
      if (!directories.length) return [];
      const paths = (await execRemote(ssh, `sh -c ${quote(projectPathsCommand(directories))}`)).split('\0');
      return directories.map((cwd, i) => paths[i]?.startsWith('/') ? paths[i] : cwd);
    }, (path, maxBytes) => readRemoteFile(ssh, path, maxBytes), (cwd, command) => runShell(ssh, cwd, command),
    (path) => listRemoteDirectory(ssh, path), (path) => listRemoteFolders(ssh, path),
    async (args, timeout, options) => {
      const cli = options ? await resolveTool(ssh, options.useToolDirectory !== false && executable.file.includes('/.gate/tools/')
        ? posix.join(posix.dirname(executable.file), options.executable) : options.executable) : executable;
      return execRemote(ssh, toolCommand(cli, args), timeout, options?.stdin);
    });
    if (settings.authType === 'local') rpc.openTerminal = (args, directory, seconds) => new Promise((resolve, reject) => {
      // Its own process group (a LocalClient option), so that ending it takes its helpers along and nothing else.
      const options = { pty: { cols: 80, rows: 24, term: 'xterm-256color' }, ownGroup: true };
      // Tools can outlive a closed terminal and Gate can stop at any time, so a helper removes the directory as soon as
      // either is gone or the time is up. Closing the terminal signals the whole group; the helper has to survive that.
      const script = `cd -- ${quote(directory)} || exit $?
        (trap '' HUP TERM; n=0
          while [ $n -lt ${seconds} ] && kill -0 $$ && kill -0 ${process.pid}; do sleep 1; n=$((n + 1)); done
          rm -rf -- ${quote(directory)} || { sleep 1; rm -rf -- ${quote(directory)}; }
          kill -KILL 0) </dev/null >/dev/null 2>&1 &
        exec ${[executable.file, ...args].map(quote).join(' ')}`;
      ssh.exec(`exec ${toolShell(executable, script)}`, options, (error, stream) => error ? reject(error) : resolve(stream));
    });
    ssh.once('close', () => rpc.close());
    return await initializeAcp(rpc, launch.name);
  } catch (error) { ssh.destroy(); throw error; }
}
