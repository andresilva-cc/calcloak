import { randomBytes } from 'node:crypto';

import * as msal from '@azure/msal-node';
import { GaxiosError } from 'gaxios';
import type { OAuth2Client } from 'google-auth-library';
import type { Redis } from 'ioredis';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { createGoogleOAuthClient } from '@calcloak/shared/googleTransporter';
import { isTransientNetworkError } from '@calcloak/shared/errorCode';

import { decrypt, encrypt } from '../lib/crypto.js';
import logger from '../lib/logger.js';
import type { Account } from '../db/schema.js';
import type * as schema from '../db/schema.js';
import type { createRepository } from '../db/repository.js';
import { notifyAccessRevoked, notifyTokenRefreshFailure } from '../sync/notifications.js';

type Db = PostgresJsDatabase<typeof schema>;

export class NeedsReauthError extends Error {
  readonly email: string;

  constructor(email: string) {
    super('Account needs re-authentication');
    this.name = 'NeedsReauthError';
    this.email = email;
  }
}

export type ValidToken =
  | { provider: 'google'; client: OAuth2Client }
  | { provider: 'microsoft'; accessToken: string };

/** Terminal OAuth error codes — indicate an invalid/revoked grant. */
const TERMINAL_ERROR_CODES = new Set([
  'invalid_grant',
  'token_revoked',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
]);

/**
 * Returns true when the error clearly indicates an invalid/revoked grant.
 * These errors warrant marking the account as needs_reauth immediately.
 *
 * Google `refreshAccessToken` throws GaxiosError with response.data.error,
 * or a plain Error whose message contains the error code.
 * Microsoft MSAL throws errors with errorCode or message containing the code.
 */
function isTerminalTokenError(err: unknown): boolean {
  // Extract the error code string from various error shapes
  let code = '';
  if (err instanceof GaxiosError) {
    const data = err.response?.data as Record<string, unknown> | undefined;
    const dataError = typeof data?.['error'] === 'string' ? data['error'] : '';
    code = dataError || String(err.message ?? '');
    // Treat 400 or 401 HTTP responses as terminal only when they carry a known terminal code
    if (err.status === 400 || err.status === 401) {
      return TERMINAL_ERROR_CODES.has(dataError) || TERMINAL_ERROR_CODES.has(code);
    }
    // Other status codes (5xx, 429, etc.) are transient
    if (typeof err.status === 'number' && err.status >= 400) {
      return false;
    }
    return TERMINAL_ERROR_CODES.has(dataError);
  }
  if (err instanceof Error) {
    // MSAL errors expose .errorCode; plain errors may have the code in .message
    const msalErr = err as Error & { errorCode?: string };
    code = msalErr.errorCode ?? err.message;
    // Check for known terminal codes in the code string
    for (const terminal of TERMINAL_ERROR_CODES) {
      if (code.toLowerCase().includes(terminal)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Wraps a DB write failure that occurred after a successful provider refresh.
 *
 * Classified as TRANSIENT by isTransientTokenError so that the caller does not
 * flip the account to needs_reauth — the provider already consumed/rotated the
 * refresh token so needs_reauth would be both wrong and unrecoverable.
 */
class TokenDbWriteError extends Error {
  constructor(cause: unknown) {
    super(`DB write failed after token refresh: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'TokenDbWriteError';
  }
}

/**
 * Returns true for transient errors that should NOT cause needs_reauth:
 * - Network-layer errors (ECONNRESET, ENOTFOUND, ETIMEDOUT, …)
 * - HTTP 429 Too Many Requests
 * - HTTP 5xx Server Errors
 * - DB write failures after a successful provider refresh (WB9)
 */
function isTransientTokenError(err: unknown): boolean {
  // DB write failures after a successful provider refresh are always transient —
  // the provider already consumed/rotated the refresh token so we must not flip
  // needs_reauth (that would be wrong) nor drop the new tokens (data loss).
  if (err instanceof TokenDbWriteError) return true;

  // Node.js error code from the underlying socket. isTransientNetworkError()
  // walks the `.cause` chain via getErrorCode() — native fetch (undici) wraps
  // the errno as `TypeError('fetch failed', { cause }).cause.code`, and gaxios
  // re-wraps that TypeError under `.error` rather than copying it to `.code`.
  // Independent of the GaxiosError-specific HTTP-status checks below, since
  // GaxiosError extends Error and a plain Error can carry a network errno too.
  if (err instanceof Error && isTransientNetworkError(err)) return true;

  if (err instanceof GaxiosError) {
    if (err.status === 429) return true;
    if (typeof err.status === 'number' && err.status >= 500) return true;
  }
  return false;
}

/**
 * Retries a DB token write up to maxAttempts times with exponential backoff.
 * If all attempts fail, throws TokenDbWriteError (classified as TRANSIENT).
 */
async function persistTokensWithRetry(
  updateFn: () => Promise<void>,
  maxAttempts = 3,
  baseBackoffMs = 50,
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await updateFn();
      return;
    }
    catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, baseBackoffMs * (2 ** (attempt - 1)));
        });
      }
    }
  }
  throw new TokenDbWriteError(lastErr);
}

function getGoogleClientCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set');
  }
  return { clientId, clientSecret };
}

function buildMicrosoftMsalClient(): msal.ConfidentialClientApplication {
  const clientId = process.env['MICROSOFT_CLIENT_ID'];
  const clientSecret = process.env['MICROSOFT_CLIENT_SECRET'];
  if (!clientId || !clientSecret) {
    throw new Error('MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set');
  }
  return new msal.ConfidentialClientApplication({
    auth: {
      clientId,
      clientSecret,
      authority: 'https://login.microsoftonline.com/common',
    },
  });
}

/**
 * Builds the onTokensRefreshed callback used by GoogleCalendarProvider.
 *
 * The write is conditional: it only persists if the incoming tokenExpiry is
 * strictly greater than the current DB value. This makes the callback safe
 * under concurrent execution:
 *
 * - The lock holder performs the primary refresh + DB write inside the lock.
 * - The `on('tokens')` event may fire asynchronously after the lock is
 *   released. Without a guard this could overwrite a newer token written by
 *   a second locked refresh that ran immediately after.
 * - Comparing expiries ensures the DB always converges to the latest token;
 *   an older `on('tokens')` write will be rejected because its expiry is
 *   lower than the row already present.
 *
 * We prefer this conditional-write approach over re-acquiring the lock inside
 * the handler because: (a) the handler is a plain callback with no async
 * error surfacing, (b) acquiring the lock would require a 30s timeout path,
 * and (c) expiry comparison is a single DB read + conditional write that is
 * provably monotone.
 */
export function makeTokensRefreshedCallback(
  repo: ReturnType<typeof createRepository>,
  accountId: string,
  email: string,
  logContext: string,
): (tokens: { accessToken: string; refreshToken: string; tokenExpiry: number }) => void {
  return (tokens) => {
    void (async () => {
      try {
        // Conditional write: only update if the incoming token is newer than
        // what is already in the database. This prevents stale on('tokens')
        // events from overwriting a more-recently-refreshed row.
        const current = await repo.getAccountById(accountId);
        if (!current) {
          return;
        }
        if (tokens.tokenExpiry <= current.tokenExpiry) {
          logger.debug({ accountId, logContext }, 'on(tokens): skipping write — incoming token is not newer than DB row');
          return;
        }
        await persistTokensWithRetry(() => repo.updateAccountTokens(accountId, {
          accessToken: encrypt(tokens.accessToken),
          refreshToken: encrypt(tokens.refreshToken),
          tokenExpiry: tokens.tokenExpiry,
        }));
      }
      catch (err: unknown) {
        logger.error({ accountId, email, logContext, err }, 'Failed to persist refreshed tokens');
      }
    })();
  };
}

async function ensureValidGoogleToken(
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db?: Db,
): Promise<ValidToken> {
  const { clientId, clientSecret } = getGoogleClientCredentials();
  const oauth2Client = createGoogleOAuthClient(clientId, clientSecret);

  oauth2Client.setCredentials({
    access_token: decrypt(account.accessToken),
    refresh_token: decrypt(account.refreshToken),
  });

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (account.tokenExpiry < nowSeconds + 300) {
    try {
      const { credentials } = await oauth2Client.refreshAccessToken();

      if (!credentials.access_token) {
        await repo.updateAccountStatus(account.id, 'needs_reauth');
        logger.error({ email: account.email }, 'Token refresh returned no access_token, account marked as needs_reauth');
        logger.info({ provider: 'google', outcome: 'needs_reauth' }, 'token_refresh_outcome');
        if (db) {
          await notifyAccessRevoked(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
        }
        throw new NeedsReauthError(account.email);
      }

      const newAccessToken = credentials.access_token;
      // Use credentials.refresh_token if present (rotation), otherwise fall back
      // to the current client credentials (which includes the token set via setCredentials).
      const newRefreshToken
        = credentials.refresh_token
          ?? oauth2Client.credentials.refresh_token
          ?? decrypt(account.refreshToken);

      if (credentials.refresh_token) {
        logger.info({ email: account.email }, 'Google refresh token rotated — persisting new token');
      }

      const newExpiry = credentials.expiry_date
        ? Math.floor(credentials.expiry_date / 1000)
        : nowSeconds + 3600;

      // WB9: retry the DB write; a write failure must not drop rotated tokens.
      await persistTokensWithRetry(() => repo.updateAccountTokens(account.id, {
        accessToken: encrypt(newAccessToken),
        refreshToken: encrypt(newRefreshToken),
        tokenExpiry: newExpiry,
      }));

      oauth2Client.setCredentials({
        access_token: newAccessToken,
        refresh_token: newRefreshToken,
      });

      logger.info({ email: account.email }, 'Token refreshed successfully');
      logger.info({ provider: 'google', outcome: 'success' }, 'token_refresh_outcome');
    }
    catch (err) {
      if (err instanceof NeedsReauthError) {
        throw err;
      }

      // Only mark needs_reauth for terminal (grant-level) errors.
      // Transient errors (5xx, 429, network) should surface without flipping status.
      if (isTransientTokenError(err)) {
        logger.warn({ email: account.email, err }, 'Token refresh failed with transient error; not marking needs_reauth');
        logger.info({ provider: 'google', outcome: 'transient_failure' }, 'token_refresh_outcome');
        throw err;
      }

      if (isTerminalTokenError(err) || !(err instanceof GaxiosError)) {
        // Terminal or unknown error — mark needs_reauth
        await repo.updateAccountStatus(account.id, 'needs_reauth');
        logger.error({ email: account.email, err }, 'Token refresh failed with terminal error, account marked as needs_reauth');
        logger.info({ provider: 'google', outcome: 'needs_reauth' }, 'token_refresh_outcome');
        if (db) {
          await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
        }
        throw new NeedsReauthError(account.email);
      }

      // GaxiosError with an unclassified HTTP status — mark needs_reauth (safe default)
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      logger.error({ email: account.email, err }, 'Token refresh failed, account marked as needs_reauth');
      logger.info({ provider: 'google', outcome: 'needs_reauth' }, 'token_refresh_outcome');
      if (db) {
        await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
      }
      throw new NeedsReauthError(account.email);
    }
  }

  return { provider: 'google', client: oauth2Client };
}

async function ensureValidMicrosoftToken(
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db?: Db,
): Promise<ValidToken> {
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (account.tokenExpiry >= nowSeconds + 300) {
    return { provider: 'microsoft', accessToken: decrypt(account.accessToken) };
  }

  // Empty refresh token means this account was set up before the MSAL cache
  // persistence fix — the user must re-authenticate once to obtain a valid cache.
  if (!account.refreshToken.trim()) {
    await repo.updateAccountStatus(account.id, 'needs_reauth');
    logger.info({ provider: 'microsoft', outcome: 'needs_reauth' }, 'token_refresh_outcome');
    if (db) {
      await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
    }
    throw new NeedsReauthError(account.email);
  }

  const msalClient = buildMicrosoftMsalClient();

  try {
    // Restore the persisted MSAL token cache (contains refresh token internally).
    msalClient.getTokenCache().deserialize(decrypt(account.refreshToken));

    const cachedAccounts = await msalClient.getTokenCache().getAllAccounts();
    const msalAccount = cachedAccounts.find(a => a.username === account.email) ?? cachedAccounts[0];

    if (!msalAccount) {
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      logger.error({ email: account.email }, 'No MSAL account found in token cache, account marked as needs_reauth');
      logger.info({ provider: 'microsoft', outcome: 'needs_reauth' }, 'token_refresh_outcome');
      if (db) {
        await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
      }
      throw new NeedsReauthError(account.email);
    }

    const result = await msalClient.acquireTokenSilent({
      account: msalAccount,
      scopes: ['Calendars.ReadWrite', 'offline_access', 'User.Read'],
    });

    if (!result) {
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      logger.error({ email: account.email }, 'Microsoft silent token refresh returned null, account marked as needs_reauth');
      logger.info({ provider: 'microsoft', outcome: 'needs_reauth' }, 'token_refresh_outcome');
      if (db) {
        await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
      }
      throw new NeedsReauthError(account.email);
    }

    const newExpiry = result.expiresOn
      ? Math.floor(result.expiresOn.getTime() / 1000)
      : nowSeconds + 3600;

    // Persist the updated cache (contains the rotated refresh token).
    const updatedCache = msalClient.getTokenCache().serialize();

    // WB9: retry the DB write; a write failure must not drop rotated tokens.
    await persistTokensWithRetry(() => repo.updateAccountTokens(account.id, {
      accessToken: encrypt(result.accessToken),
      refreshToken: encrypt(updatedCache),
      tokenExpiry: newExpiry,
    }));

    logger.info({ email: account.email }, 'Microsoft token refreshed successfully');
    logger.info({ provider: 'microsoft', outcome: 'success' }, 'token_refresh_outcome');

    return { provider: 'microsoft', accessToken: result.accessToken };
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      throw err;
    }

    // Only mark needs_reauth for terminal (grant-level) errors.
    // Transient errors (5xx, 429, network) should surface without flipping status.
    if (isTransientTokenError(err)) {
      logger.warn({ email: account.email, err }, 'Microsoft token refresh failed with transient error; not marking needs_reauth');
      logger.info({ provider: 'microsoft', outcome: 'transient_failure' }, 'token_refresh_outcome');
      throw err;
    }

    if (isTerminalTokenError(err)) {
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      logger.error({ email: account.email, err }, 'Microsoft token refresh failed with terminal error, account marked as needs_reauth');
      logger.info({ provider: 'microsoft', outcome: 'needs_reauth' }, 'token_refresh_outcome');
      if (db) {
        await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
      }
      throw new NeedsReauthError(account.email);
    }

    // Unknown error — mark needs_reauth (safe default)
    await repo.updateAccountStatus(account.id, 'needs_reauth');
    logger.error({ email: account.email, err }, 'Microsoft token refresh failed, account marked as needs_reauth');
    logger.info({ provider: 'microsoft', outcome: 'needs_reauth' }, 'token_refresh_outcome');
    if (db) {
      await notifyTokenRefreshFailure(db, { userId: account.userId, accountId: account.id, provider: account.provider, email: account.email });
    }
    throw new NeedsReauthError(account.email);
  }
}

// ---------------------------------------------------------------------------
// Redis-backed lock for serialising concurrent token refreshes
// ---------------------------------------------------------------------------

/**
 * Lock TTL: 30 seconds.
 * Must be longer than the maximum provider refresh time:
 * withRetry(3 attempts, 1000ms backoff) → worst case = 1000 + 2000 + 4000 = 7s.
 * 30s gives a 4× safety margin for slow provider responses.
 */
const TOKEN_REFRESH_LOCK_TTL_SECONDS = 30;

/**
 * Poll interval for waiters: 100ms.
 * A waiter re-reads the account row every 100ms until the holder's write is
 * visible (token no longer due for refresh) or the deadline is exceeded.
 */
const TOKEN_REFRESH_POLL_INTERVAL_MS = 100;

/**
 * Maximum time (ms) a waiter will poll before giving up and attempting its
 * own locked refresh. Equal to the lock TTL so that the waiter's deadline
 * coincides with Redis expiring the holder's key — i.e., the waiter only
 * takes over when the holder has provably crashed/timed out.
 */
const TOKEN_REFRESH_MAX_WAIT_MS = TOKEN_REFRESH_LOCK_TTL_SECONDS * 1000;

/**
 * Acquire a per-account Redis lock for the token-refresh critical section.
 * Returns the lock value (used to release) on success, or null if the lock
 * is held by another caller.
 *
 * Key: token-refresh:<accountId>
 * Value: 32 hex chars from CSPRNG — unguessable, so a different process
 * cannot release another holder's lock mid-refresh.
 */
async function acquireRefreshLock(redis: Redis, accountId: string): Promise<string | null> {
  const lockKey = `token-refresh:${accountId}`;
  const lockValue = randomBytes(16).toString('hex');
  const result = await redis.set(lockKey, lockValue, 'EX', TOKEN_REFRESH_LOCK_TTL_SECONDS, 'NX');
  return result === 'OK' ? lockValue : null;
}

async function releaseRefreshLock(redis: Redis, accountId: string, lockValue: string): Promise<void> {
  const lockKey = `token-refresh:${accountId}`;
  // Lua script: only delete if the value matches (prevents accidental release)
  const luaScript = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
  await redis.eval(luaScript, 1, lockKey, lockValue);
}

export interface EnsureValidTokenOptions {
  /** Only for cleanup of a disconnected account (deleted_at set): its tokens remove its own busy blocks. */
  includeDisconnected?: boolean;
}

/**
 * ensureValidToken — public API.
 *
 * Pass redis: Redis when calling from a concurrent context (BullMQ workers,
 * webhook handlers). Pass redis: null for one-shot CLI scripts that are never
 * run concurrently — the lock is intentionally skipped in that case.
 *
 * Making this parameter explicitly nullable (not optional) means a future
 * call site cannot silently omit Redis and lose the lock.
 */
export async function ensureValidToken(
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db?: Db,
  redis?: Redis | null,
  opts: EnsureValidTokenOptions = {},
): Promise<ValidToken> {
  if (account.status === 'needs_reauth') {
    logger.warn({ email: account.email }, 'Account needs re-authentication, skipping');
    throw new NeedsReauthError(account.email);
  }

  // Serialize concurrent token-refreshes per account via a Redis lock.
  // Without a lock, two concurrent workers can both decide to refresh and the
  // second write overwrites with the consumed (first) Google refresh token.
  if (redis) {
    return ensureValidTokenWithLock(account, repo, db, redis, opts);
  }

  if (account.provider === 'microsoft') {
    return ensureValidMicrosoftToken(account, repo, db);
  }

  return ensureValidGoogleToken(account, repo, db);
}

/**
 * Serialises token refreshes via a Redis lock.
 *
 * Correctness invariant:
 *   - The expiry decision, provider refresh, and DB write all happen INSIDE
 *     the lock by the holder.
 *   - A caller that fails to acquire the lock polls the DB row until the
 *     token is no longer due for refresh (meaning the holder wrote it), or
 *     until TOKEN_REFRESH_MAX_WAIT_MS elapses.
 *   - Only when the deadline is exceeded (holder crashed before writing) does
 *     the waiter attempt its own locked refresh.
 *   - The waiter NEVER calls ensureValidGoogleToken / ensureValidMicrosoftToken
 *     directly while another holder may be active.
 */
async function ensureValidTokenWithLock(
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db: Db | undefined,
  redis: Redis,
  opts: EnsureValidTokenOptions,
): Promise<ValidToken> {
  const reloadAccount = (id: string) => (opts.includeDisconnected ? repo.getAccountByIdIncludingDisconnected(id) : repo.getAccountById(id));
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const isDueForRefresh = (acc: Account) => acc.tokenExpiry < nowSeconds() + 300;

  const lockValue = await acquireRefreshLock(redis, account.id);

  if (lockValue === null) {
    // Another worker holds the lock — poll until the token is fresh or deadline.
    logger.debug({ accountId: account.id }, 'Token refresh lock held by another worker; polling for fresh token');

    const deadline = Date.now() + TOKEN_REFRESH_MAX_WAIT_MS;

    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, TOKEN_REFRESH_POLL_INTERVAL_MS);
      });

      const refreshed = await reloadAccount(account.id);
      if (!refreshed) {
        throw new NeedsReauthError(account.email);
      }
      if (refreshed.status === 'needs_reauth') {
        throw new NeedsReauthError(refreshed.email);
      }
      if (!isDueForRefresh(refreshed)) {
        // Holder wrote a fresh token — return it without a provider call.
        logger.debug({ accountId: account.id }, 'Waiter: received fresh token written by lock holder');
        if (refreshed.provider === 'microsoft') {
          return { provider: 'microsoft', accessToken: decrypt(refreshed.accessToken) };
        }
        const { clientId, clientSecret } = getGoogleClientCredentials();
        const client = createGoogleOAuthClient(clientId, clientSecret);
        client.setCredentials({
          access_token: decrypt(refreshed.accessToken),
          refresh_token: decrypt(refreshed.refreshToken),
        });
        return { provider: 'google', client };
      }
    }

    // Deadline exceeded — holder likely crashed before writing. Attempt our
    // own locked refresh so the account is not permanently stale.
    logger.warn(
      { accountId: account.id, waitMs: TOKEN_REFRESH_MAX_WAIT_MS },
      'Token refresh lock wait deadline exceeded; attempting own locked refresh',
    );
    return ensureValidTokenWithLock(account, repo, db, redis, opts);
  }

  try {
    // Re-read inside the lock in case another worker already refreshed between
    // our initial check and lock acquisition.
    const current = await reloadAccount(account.id);
    if (!current) {
      throw new NeedsReauthError(account.email);
    }
    if (current.status === 'needs_reauth') {
      throw new NeedsReauthError(current.email);
    }

    if (current.provider === 'microsoft') {
      return await ensureValidMicrosoftToken(current, repo, db);
    }
    return await ensureValidGoogleToken(current, repo, db);
  }
  finally {
    await releaseRefreshLock(redis, account.id, lockValue);
  }
}
