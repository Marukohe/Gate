import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { removeStaleSocket } from '../account/socket.js';

it('refuses live sockets and other files at the Gate socket path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-socket-'));
  try {
    const path = join(dir, 'gate.sock');
    await removeStaleSocket(path);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(path, resolve));
    await expect(removeStaleSocket(path)).rejects.toThrow('already listening');
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    const file = join(dir, 'file');
    writeFileSync(file, '');
    await expect(removeStaleSocket(file)).rejects.toThrow('occupied');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
