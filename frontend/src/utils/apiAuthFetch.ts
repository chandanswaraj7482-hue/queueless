// Attaches the browser's session tokens to every request bound for the Queueless API,
// so individual pages don't have to remember to add an Authorization header.
import { API_BASE_URL } from '../config/api';
import { getAllAuthTokens } from './auth';

let installed = false;

export function installApiAuthFetch() {
  if (installed || typeof window === 'undefined' || !window.fetch) return;
  installed = true;
  const nativeFetch = window.fetch.bind(window);
  const apiOrigin = (() => {
    try {
      return new URL(API_BASE_URL, window.location.href).origin;
    } catch {
      return '';
    }
  })();

  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const resolved = new URL(url, window.location.href);
      const isApi =
        resolved.pathname.startsWith('/api/') &&
        (resolved.origin === apiOrigin || resolved.origin === window.location.origin);
      if (isApi) {
        const tokens = getAllAuthTokens();
        if (tokens.length) {
          const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
          if (!headers.has('Authorization')) {
            headers.set('Authorization', `Bearer ${tokens.join(',')}`);
          }
          return nativeFetch(input, { ...init, headers });
        }
      }
    } catch {
      // fall through to the untouched request
    }
    return nativeFetch(input, init);
  };
}
