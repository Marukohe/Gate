import { setTimeout as delay } from 'node:timers/promises';
import type { CodexRpc, RpcMessage } from './connection.js';

export async function readLogin(rpc: CodexRpc) {
  const result = await rpc.request('account/read', { refreshToken: false }, 3000);
  const loginRequired = typeof result?.requiresOpenaiAuth === 'boolean' ? result.requiresOpenaiAuth : undefined;
  if (result?.account === null) return { signedIn: false, loginRequired };
  const type = result?.account?.type;
  if (type === 'apiKey' || type === 'amazonBedrock' || type === 'gcp') return { signedIn: true, loginRequired: false };
  if (type === 'chatgpt' || type === 'chatgptAuthTokens') return { signedIn: true, loginRequired };
}

// Even a native account switch can revoke network access for a running turn. Include
// other clients' loaded threads, not just Gate's visible (filtered, possibly stale) list.
async function busy(rpc: CodexRpc, signal: AbortSignal) {
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const page: { data: string[]; nextCursor?: string | null } = await rpc.request('thread/loaded/list', { cursor, limit: 20 });
    if (!Array.isArray(page?.data)) throw new Error('Cannot check active conversations.');
    const states = await Promise.all(page.data.map(async (threadId: string) => {
      const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false });
      return thread.status?.type;
    }));
    if (states.includes('active')) return true;
    if (!states.every(state => ['idle', 'systemError', 'notLoaded'].includes(state))) throw new Error('Unknown thread state.');
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return false;
}

export async function authorize(rpc: CodexRpc, signal: AbortSignal, print: (line: string) => void) {
  let waiting = false;
  while (true) {
    signal.throwIfAborted();
    const status = await readLogin(rpc);
    if (status?.signedIn) return;
    if (!status?.loginRequired) throw new Error('Device sign-in is unavailable.');
    if (!await busy(rpc, signal)) break;
    if (!waiting) {
      print('Waiting for active Codex');
      print('conversations to finish…');
    }
    waiting = true;
    await delay(2000, undefined, { signal });
  }
  signal.throwIfAborted();
  const result = await rpc.request('account/login/start', { type: 'chatgptDeviceCode' });
  const { loginId, verificationUrl, userCode } = result ?? {};
  if (result?.type !== 'chatgptDeviceCode' || !loginId || typeof loginId !== 'string') throw new Error('No device login.');
  let pending = true;
  const cancelLogin = () => {
    if (pending) void rpc.request('account/login/cancel', { loginId }).catch(() => {});
    pending = false;
  };
  try {
    signal.throwIfAborted();
    if (typeof verificationUrl !== 'string' || !/^https:\/\/[!-~]+$/.test(verificationUrl)
        || typeof userCode !== 'string' || !/^[A-Za-z0-9-]+$/.test(userCode)) throw new Error('Invalid device login.');
    await new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean) => {
        rpc.off('event', onEvent);
        rpc.off('disconnected', cancel);
        signal.removeEventListener('abort', cancel);
        if (ok) resolve();
        else reject(new Error('Device login did not finish.'));
      };
      const cancel = () => {
        // Send the cancellation before a new Gate turn goes onto the same connection.
        cancelLogin();
        finish(false);
      };
      const onEvent = ({ method, params }: RpcMessage) => {
        if (method !== 'account/login/completed' || params?.loginId !== loginId) return;
        pending = false;
        finish(params.success === true);
      };
      rpc.on('event', onEvent);
      rpc.once('disconnected', cancel);
      signal.addEventListener('abort', cancel, { once: true });
      print('Open this link in a browser');
      print(verificationUrl);
      print('Enter this one-time code');
      print(userCode);
      print('Do not share this code.');
      print('Waiting for sign-in…');
    });
  } finally {
    cancelLogin();
  }
  if (!(await readLogin(rpc))?.signedIn) throw new Error('Codex has no active account.');
}
