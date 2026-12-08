import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpRpc } from '../../agents/acp/rpc.js';

it('keeps a pending native approval and resumes its turn after the parent reconnects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-desktop-'));
  const socket = join(dir, 'gate.sock');
  const cli = join(dir, 'fixture');
  await writeFile(cli, `#!/usr/bin/env node
const lines = require('node:readline').createInterface({input:process.stdin});
const send = message => console.log(JSON.stringify({jsonrpc:'2.0', ...message}));
let prompt;
lines.on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'initialize') send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}}});
  if (method === 'session/new') send({id,result:{sessionId:'session'}});
  if (method === 'session/prompt') {
    prompt = id;
    send({id:'decision',method:'session/request_permission',params:{sessionId:'session',options:[{optionId:'exit-plan-default',kind:'allow_once'}]}});
  }
  if (id === 'decision') send({id:prompt,result:{stopReason:'end_turn'}});
});
`, {mode:0o700});
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../child.ts', import.meta.url)), socket]);
  const exited = once(child, 'exit');
  let wire: AcpRpc | undefined;
  async function attach() {
    const stream = createConnection(socket);
    await once(stream, 'connect');
    wire = new AcpRpc(stream);
    await wire.request('attach', { tool: 'claude', file: cli, path: process.env.PATH });
    return wire;
  }
  try {
    await expect.poll(async () => (await stat(socket).catch(() => null))?.mode).toBe(0o140600);
    const first = await attach();
    await first.request('create', { args: [dir] });
    const { turnId } = await first.request('input', { args: ['session', 'hello', null, null, null, null] });
    first.close();
    const second = await attach();
    await expect.poll(async () => (await second.request('detail', {args:['session']})).requests.length).toBe(1);
    await expect(second.request('prepareUpdate')).rejects.toThrow(/busy/);
    await second.request('answer', {args:['session','decision',{decision:'exit-plan-default'}]});
    await expect.poll(() => second.request('turnProgress', {args:['session',turnId]})).toEqual({status:'done'});
    expect((await second.request('health')).build).toMatch(/^[a-f0-9]{64}$/);
    expect(await second.request('prepareUpdate')).toBe(true);
    await expect(second.request('create', {args:[dir]})).rejects.toThrow(/restarting/);
    second.close();
    const third = await attach();
    expect(await third.request('prepareUpdate')).toBe(true);
  } finally {
    wire?.close();
    child.kill();
    await exited;
    await rm(dir, { recursive:true, force:true });
  }
});
