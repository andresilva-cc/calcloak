import { useNavigate } from 'react-router-dom';

import { SESSION_EMAIL_KEY } from '../auth-constants.js';
import { api, ApiError } from '../api.js';

/**
 * Returns an async `redirect()` function that navigates to the right page
 * after login. Pending invite users always go to /dashboard; active users
 * are routed based on whether they have existing sync mappings.
 */
export function usePostLoginRedirect(): () => Promise<void> {
  const navigate = useNavigate();

  return async function redirect(): Promise<void> {
    sessionStorage.removeItem(SESSION_EMAIL_KEY);
    try {
      // Check user status first — pending_invite goes to /dashboard (InviteBanner visible)
      const me = await api.get<{ status: string }>('/users/me');
      if (me.status === 'pending_invite') {
        void navigate('/dashboard');
        return;
      }
      // Active user: route based on mappings
      const mappings = await api.get<Array<{ id: string }>>('/sync-mappings');
      if (mappings.length === 0) {
        void navigate('/setup/accounts');
      }
      else {
        void navigate('/dashboard');
      }
    }
    catch (err) {
      // 403 INVITE_REQUIRED means gated endpoint rejected pending user — go to dashboard
      if (err instanceof ApiError && err.status === 403 && err.code === 'INVITE_REQUIRED') {
        void navigate('/dashboard');
        return;
      }
      void navigate('/setup/accounts');
    }
  };
}
