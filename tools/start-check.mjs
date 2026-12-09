// Start the built server with the current runtime (Node in CI) and wait until it answers. Vitest and Bun accept
// module forms that Node rejects at load time, so the unit and browser suites alone cannot catch a startup crash.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = await new Promise((resolve) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const data = mkdtempSync(join(tmpdir(), 'gate-start-'));
const child = spawn(process.execPath, ['server/dist/index.js'], {
  env: { ...process.env, GATE_DATA_DIR: data, PORT: String(port), HOST: '127.0.0.1', GATE_PREVIEW_PORT: 'off', GATE_TOKEN: 'start-check' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
let exited = false;
let stopping = false;
child.once('exit', (code, signal) => { exited = true; if (!stopping) console.error(`Gate exited during startup (${signal ?? code}).`); });
try {
  for (let attempt = 0; attempt < 60 && !exited; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const response = await fetch(`http://127.0.0.1:${port}/api/gate`, { headers: { Authorization: 'Bearer start-check' } }).catch(() => undefined);
    if (response?.ok) { console.log(`Gate started under ${process.release.name} ${process.version}.`); process.exitCode = 0; break; }
    process.exitCode = 1;
  }
} finally {
  stopping = true;
  child.kill('SIGTERM');
  rmSync(data, { recursive: true, force: true });
}
