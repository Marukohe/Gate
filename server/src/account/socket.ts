import { lstatSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';

// Remove a socket left behind by an earlier run. Refuse other files and sockets that still accept connections.
export async function removeStaleSocket(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSocket()) throw new Error(`Gate socket path is occupied: ${path}`);
  const live = await new Promise<boolean>((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  if (live) throw new Error(`Another Gate is already listening on ${path}`);
  unlinkSync(path);
}
