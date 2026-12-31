import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import ssh2 from 'ssh2';
import { expect, it, vi } from 'vitest';
import { AccountGates } from '../account/manager.js';
import { createAgentService } from '../agents/registry.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { httpErrorBody, httpStatus } from '../http-error.js';
import { log } from '../logger.js';
import { routes } from '../routes.js';
import { connectionKey } from '../ssh.js';
import { resolveSshHost } from '../ssh-config.js';
import { sshFailure } from '../ssh-error.js';

it('tests, saves and edits an imported encrypted SSH key without returning credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-ssh-'));
  const passphrase = ' test key 口令 ';
  const privateKeyPath = join(dir, 'locked');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-a', '1', '-N', passphrase, '-f', privateKeyPath]);
  const unlocked = ssh2.utils.generateKeyPairSync('ed25519');
  writeFileSync(join(dir, 'unlocked'), unlocked.private);
  const keys = [readFileSync(privateKeyPath + '.pub'), unlocked.public].map(data => {
    const key = ssh2.utils.parseKey(data);
    if (key instanceof Error) throw key;
    return key;
  });
  // Only accept signed requests for the two generated keys. Never run a client command.
  let platform = 'Linux\nx86_64';
  const sshd = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey' || ctx.username !== 'test') return ctx.reject();
      const key = keys.find(k => k.getPublicSSH().equals(ctx.key.data));
      if (!key || (ctx.signature && !key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo))) return ctx.reject();
      ctx.accept();
    });
    client.on('session', accept => accept().on('exec', (open, _reject, info) => {
      const stream = open();
      stream.write(info.command === 'uname -s; uname -m' ? platform : '\0gate-path:/bin\0gate-tool-0:/bin/codex\0');
      stream.exit(0);
      stream.end();
    }));
  });
  await new Promise<void>(resolve => sshd.listen(0, '127.0.0.1', resolve));
  const port = (sshd.address() as AddressInfo).port;
  const config = join(dir, 'config');
  writeFileSync(config, `Host box\n HostName 127.0.0.1\n Port ${port}\n User test\n IdentityFile "${privateKeyPath}"\n`);
  const host = await resolveSshHost('box', config);
  const fields = { name: host.alias, host: host.host, port: host.port, username: host.username,
    authType: 'privateKey' as const, privateKeyPath: host.identityFiles[0] };
  const db = createDb(':memory:');
  const agents = createAgentService(db);
  const events: unknown[] = [];
  agents.on('event', event => events.push(event));
  const peers = new Gateways(db, event => events.push(event));
  const accounts = new AccountGates(db, peers, dir);
  const app = express();
  app.use(express.json());
  app.use(peers.router());
  app.use(routes(db, agents, undefined, undefined, peers, undefined, accounts));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.status(httpStatus(error)).json(httpErrorBody(error)));
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => http.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const checkPublic = (body: string) => {
    for (const secret of [passphrase, 'wrong-secret', 'password-secret', 'PRIVATE KEY', 'invalid-key-bytes']) {
      expect(body).not.toContain(secret);
    }
  };
  const request = async (path: string, body?: object, method = 'POST') => {
    const response = await fetch(origin + path, body && {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...fields, ...body }),
    });
    const text = await response.text();
    checkPublic(text);
    return JSON.parse(text);
  };
  const logs = [vi.spyOn(log, 'debug'), vi.spyOn(log, 'info'), vi.spyOn(log, 'warn'), vi.spyOn(log, 'error')];
  try {
    const test = '/ssh/accounts/test';
    const malformed = await fetch(origin + test, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{"passphrase":"wrong-secret" invalid}' });
    expect(await malformed.json()).toEqual({ error: 'Invalid JSON request.' });
    expect(await request(test, {})).toMatchObject({ errorCode: 'passphrase_required', error: expect.any(String) });
    expect(await request('/ssh/accounts', { passphrase: 'wrong-secret' })).toMatchObject({ errorCode: 'passphrase_incorrect' });
    expect(await request(test, { privateKeyPath: join(dir, 'missing') })).toMatchObject({ errorCode: 'key_unreadable' });
    writeFileSync(join(dir, 'broken'), 'invalid-key-bytes');
    for (const path of [join(dir, 'broken'), privateKeyPath + '.pub']) {
      expect(await request(test, { privateKeyPath: path, passphrase })).toMatchObject({ errorCode: 'key_invalid' });
    }
    expect(await request(test, { passphrase, username: 'rejected' })).toMatchObject({ errorCode: 'auth_failed' });
    expect(await request(test, { authType: 'password', password: 'password-secret' })).toMatchObject({ errorCode: 'auth_failed' });
    expect(await request(test, { passphrase })).toEqual({ ok: true });
    expect(db.listServers()).toHaveLength(0);
    const saved = await request('/ssh/accounts', { passphrase });
    expect(saved).toMatchObject({ hasPassphrase: true, hasPassword: false });
    expect(saved).not.toHaveProperty('passphrase');
    const url = '/ssh/accounts/' + saved.id;
    expect(await request(url + '/test', {})).toEqual({ ok: true });
    expect(await request(url + '/test', { passphrase: null })).toMatchObject({ errorCode: 'passphrase_required' });
    expect(await request(url, { passphrase: 'wrong-secret' }, 'PUT')).toMatchObject({ errorCode: 'passphrase_incorrect' });
    expect(await request(url, { name: 'Edited' }, 'PUT')).toMatchObject({ name: 'Edited', hasPassphrase: true });
    expect(await request(url, { passphrase: '' }, 'PUT')).toMatchObject({ hasPassphrase: true });
    expect(db.listServers().find(s => s.tool === 'codex')?.passphrase).toBe(passphrase);
    expect((await request('/servers')).every((s: object) => !('passphrase' in s) && !('password' in s))).toBe(true);
    const plain = { privateKeyPath: join(dir, 'unlocked'), passphrase: null };
    expect(await request(url, plain, 'PUT')).toMatchObject({ hasPassphrase: false });
    expect(db.getServer(saved.id)?.passphrase).toBe('');
    expect(await request(url, { passphrase }, 'PUT')).toMatchObject({ hasPassphrase: true });
    expect(connectionKey(fields, 'tool')).not.toBe(connectionKey({ ...fields, passphrase }, 'tool'));

    // Account deployment uses the saved key. An unsupported platform stops it before any remote writes.
    platform = 'FreeBSD\narmv7';
    expect(await request(test, { passphrase })).toMatchObject({ errorCode: 'unsupported_system' });
    accounts.start();
    await vi.waitFor(() => expect(accounts.status(saved.id)?.state).toBe('error'));
    expect((await request('/monitor')).servers).toMatchObject([{ errorCode: 'unsupported_system', error: expect.any(String) }]);
    checkPublic(JSON.stringify(events));
    checkPublic(JSON.stringify(logs.flatMap(spy => spy.mock.calls)));
  } finally {
    for (const spy of logs) spy.mockRestore();
    accounts.close();
    peers.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    sshd.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it('uses SSH and socket diagnostics, not untrusted message text, for connection failures', () => {
  for (const [cause, code] of [
    [{ code: 'ENOTFOUND' }, 'host_not_found'],
    [{ code: 'ECONNREFUSED' }, 'connection_refused'],
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ level: 'client-timeout' }, 'timeout'],
    [{ code: 'ECONNRESET' }, 'other'],
  ] as const) {
    const error = sshFailure(Object.assign(new Error('bad passphrase: private-secret'), cause));
    expect(error.errorCode).toBe(code);
    expect(error.message).not.toContain('private-secret');
  }
});
