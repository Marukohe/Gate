export const signInEvent = 'gate-sign-in';
let signInRevision = 0;
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function requestSignIn() {
  window.dispatchEvent(new Event(signInEvent));
}

async function request(path: string, options?: RequestInit, allowNotModified = false): Promise<Response> {
  const revision = signInRevision;
  const response = await fetch(`/api${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options?.headers } });
  if (!response.ok && !(allowNotModified && response.status === 304)) {
    const body = await response.json().catch(() => null);
    const message = typeof body?.error === 'string' ? body.error : 'Request failed';
    // Ignore authentication failures from requests issued before the current sign-in.
    if (path !== '/auth' && revision === signInRevision &&
      (response.status === 401 || /^Access token required\.?$/.test(message))) requestSignIn();
    throw new ApiError(response.status, message, body);
  }
  return response;
}
export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await request(path, options);
  return response.status === 204 ? null as T : response.json();
}

export interface Snapshot<T> { etag: string | null; data: T }

export async function readSnapshot<T>(path: string, previous?: Snapshot<T>, signal?: AbortSignal): Promise<Snapshot<T>> {
  const response = await request(path, { signal, ...(previous?.etag && { headers: { 'If-None-Match': previous.etag } }) }, !!previous?.etag);
  if (response.status === 304 && previous) return previous;
  return { etag: response.headers.get('ETag'), data: await response.json() };
}
export const post = <T>(path: string, body: object, options?: RequestInit) =>
  api<T>(path, { ...options, method: 'POST', body: JSON.stringify(body) });

export async function signIn(token: FormDataEntryValue | null) {
  await post('/auth', { token });
  const { authenticated } = await api<{ authenticated: boolean }>('/auth');
  if (!authenticated) throw new Error('Gate could not keep you signed in. Check whether your browser accepts cookies for this address.');
  signInRevision++;
}
