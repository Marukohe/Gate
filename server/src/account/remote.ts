// Talk to an account Gate's private Unix socket through an existing SSH connection.
import type { Client, ClientChannel } from 'ssh2';

export function openSocket(ssh: Client, path: string) {
  return new Promise<ClientChannel>((resolve, reject) =>
    ssh.openssh_forwardOutStreamLocal(path, (error, stream) => error ? reject(error) : resolve(stream)));
}

// A minimal HTTP/1.0 exchange keeps health checks independent of the runtime's HTTP client.
export async function socketJson<T>(ssh: Client, path: string, token: string, route: string, timeout = 5_000): Promise<T> {
  const stream = await openSocket(ssh, path);
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { stream.close(); reject(new Error('Account Gate did not respond.')); }, timeout);
    stream.on('data', (data: Buffer) => {
      size += data.length;
      if (size > 1024 * 1024) { stream.close(); reject(new Error('Unexpected account Gate response size.')); }
      else chunks.push(data);
    });
    stream.on('error', (error: Error) => { clearTimeout(timer); reject(error); });
    // The server closes after an HTTP/1.0 response; an SSH channel closes once both sides have ended.
    stream.once('end', () => stream.end());
    stream.on('close', () => {
      clearTimeout(timer);
      const response = Buffer.concat(chunks).toString();
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1]);
      const body = response.slice(response.indexOf('\r\n\r\n') + 4);
      if (status !== 200) { reject(new Error(`Account Gate returned HTTP ${status || 'error'}.`)); return; }
      try { resolve(JSON.parse(body) as T); } catch { reject(new Error('Invalid account Gate response.')); }
    });
    // Do not half-close: Node HTTP servers drop a connection once the client ends its side.
    stream.write(`GET ${route} HTTP/1.0\r\nHost: gate\r\nAuthorization: Bearer ${token}\r\nAccept-Encoding: identity\r\n\r\n`);
  });
}
