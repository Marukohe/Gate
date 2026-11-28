export const signInEvent = 'gate-sign-in';
let signInRevision = 0;

export function requestSignIn() {
  window.dispatchEvent(new Event(signInEvent));
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const revision = signInRevision;
  const response = await fetch(`/api${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options?.headers } });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const message = typeof body?.error === 'string' ? body.error : 'Request failed';
    // Ignore authentication failures from requests issued before the current sign-in.
    if (path !== '/auth' && revision === signInRevision &&
      (response.status === 401 || /^Access token required\.?$/.test(message))) requestSignIn();
    throw new Error(message);
  }
  return response.status === 204 ? null as T : response.json();
}
export const post = <T>(path: string, body: object) => api<T>(path, { method: 'POST', body: JSON.stringify(body) });

export async function signIn(token: FormDataEntryValue | null) {
  await post('/auth', { token });
  const { authenticated } = await api<{ authenticated: boolean }>('/auth');
  if (!authenticated) throw new Error('Gate could not keep you signed in. Check whether your browser accepts cookies for this address.');
  signInRevision++;
}
