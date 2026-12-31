import { EventEmitter } from 'node:events';

// Present a native device authorization in the existing login terminal. No PTY or second CLI is involved.
export function deviceChannel(login: (signal: AbortSignal, print: (line: string) => void) => Promise<void>,
  parent: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal, AbortSignal.timeout(15 * 60_000)]);
  const channel = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(), writableLength: 0,
    write(data: Buffer) { if (data.includes(3)) stop.abort(); },
    setWindow() { /* Static instructions wrap in the terminal. */ },
  });
  const print = (line: string) => channel.emit('data', Buffer.from(line + '\r\n'));
  // Attach terminal listeners before emitting the first output or exit.
  setImmediate(async () => {
    let success = false;
    try {
      await login(signal, print);
      success = true;
      print('Signed in.');
    } catch {
      if (!parent.aborted) {
        print('Sign-in did not finish.');
        print('Wait until all chats are idle.');
        print('Try again or update the tool.');
      }
    }
    channel.emit('exit', success ? 0 : 1);
    channel.emit('close');
  });
  return channel;
}
