import { api } from '../api.js';
import { getUserFriendlyError } from './error.js';

/**
 * Starts the OAuth reconnect flow for a provider account.
 * Always returns to /accounts after OAuth — the only reconnect destination
 * whitelisted server-side (see accounts.ts ALLOWED_REDIRECT_PATHS).
 * Redirects window.location.href — never returns on success.
 *
 * @param provider - 'google' or 'microsoft'
 * @param accountId - id of the account being reconnected, when known. The server
 *   embeds its identity in the OAuth state so the callback can reject a mismatched
 * consent — omit for the "Connect account" (new account) flow.
 * @returns error message string on failure, null on success (redirect in flight)
 */
export async function reconnectAccount(
  provider: 'google' | 'microsoft',
  accountId?: string,
): Promise<string | null> {
  try {
    const params = new URLSearchParams({ from: '/accounts' });
    if (accountId !== undefined) {
      params.set('accountId', accountId);
    }
    const { url } = await api.get<{ url: string }>(`/accounts/connect/${provider}?${params.toString()}`);
    window.location.href = url;
    return null;
  }
  catch (err) {
    return getUserFriendlyError(err, 'Failed to start reconnect flow.');
  }
}
