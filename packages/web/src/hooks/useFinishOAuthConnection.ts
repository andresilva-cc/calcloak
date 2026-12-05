import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';

import { api } from '../api.js';

/**
 * After Google/Microsoft consent the API parks the result and sends the browser back here
 * with `?pending=<id>`. Finishing it is an authenticated call, so the server can check that
 * the signed-in user is the one who started the connection. Returns true while finishing.
 */
export function useFinishOAuthConnection(): boolean {
  const [searchParams] = useSearchParams();
  const pending = searchParams.get('pending');
  const startedRef = useRef(false);

  useEffect(() => {
    if (!pending || startedRef.current) return;
    startedRef.current = true;
    api.post<{ location: string }>('/accounts/connect/complete', { pending })
      .then(({ location }) => window.location.replace(location))
      .catch(() => {
        const url = new URL(window.location.href);
        url.searchParams.delete('pending');
        url.searchParams.set('error', 'oauth_failed');
        window.location.replace(url.toString());
      });
  }, [pending]);

  return pending !== null;
}
