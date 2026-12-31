import { parseRoute } from '@/hooks/use-hash-route';

/** The access token in a sign-in link (`#token=…`), or nothing. */
export function linkToken(hash: string): string | undefined {
  if (!/^#token=/.test(hash)) return;
  const value = hash.slice('#token='.length);
  try { return decodeURIComponent(value); } catch { return value; }
}

let waiting: string | undefined;
let notify: (() => void) | undefined;

function take(previous: string) {
  const token = linkToken(location.hash);
  if (token === undefined) return false;
  // Replace this history entry before anything else can read the address, report it or offer it again.
  history.replaceState(null, '', location.pathname + location.search + previous);
  waiting = token || undefined;
  return true;
}

/** Runs before the page is drawn. A link can also be opened in a tab that already shows Gate, which only changes the hash. */
export function watchTokenLinks() {
  take('');
  window.addEventListener('hashchange', (event) => {
    let previous = '';
    try { previous = new URL(event.oldURL).hash; } catch { /* Keep the start page. */ }
    // The page behind the link stays as it is, so nobody else may take this for navigation.
    if (take(previous && parseRoute(previous) ? previous : '')) {
      event.stopImmediatePropagation();
      if (waiting) notify?.();
    }
  });
}

/** Hands over the token once. It is never kept in browser storage. */
export function takeLinkToken() {
  const token = waiting;
  waiting = undefined;
  return token;
}

export function onLinkToken(listener: () => void) {
  notify = listener;
  return () => { if (notify === listener) notify = undefined; };
}
