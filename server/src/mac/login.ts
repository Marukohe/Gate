import { Duplex, PassThrough } from 'node:stream';
import type { Client } from 'ssh2';
import { desktopWire } from './deploy.js';

// The desktop process owns the login PTY so the CLI sees the same keychain as its ACP session.
export async function desktopLogin(ssh: Client, socket: string, tool: string, file: string, path: string,
  dimensions: { rows: number; cols: number }) {
  const wire = await desktopWire(ssh, socket);
  const channel = Object.assign(new Duplex({
    read() {},
    write(data, _encoding, done) {
      wire.send({ method: 'loginInput', params: { data: data.toString('base64') } }).then(() => done(), done);
    },
  }), { stderr: new PassThrough(), setWindow() {} });
  wire.once('disconnected', () => channel.destroy());
  wire.on('event', ({ method, params }) => {
    if (method === 'loginOutput') channel.push(Buffer.from(params.data, 'base64'));
    if (method === 'loginExit') {
      channel.emit('exit', params.code);
      channel.destroy();
    }
  });
  await wire.request('login', { tool, file, path, ...dimensions });
  return channel;
}
