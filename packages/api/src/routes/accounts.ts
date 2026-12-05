import { randomUUID } from 'node:crypto';

import * as Sentry from '@sentry/node';
import { google } from 'googleapis';
import * as msal from '@azure/msal-node';
import { and, count, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { jwtVerify, SignJWT } from 'jose';
import { encrypt } from '@calcloak/shared/crypto';
import type { getDb } from '@calcloak/shared/db';
import { getErrorCode, isTransientNetworkError } from '@calcloak/shared/errorCode';
import { createGoogleOAuthClient } from '@calcloak/shared/googleTransporter';
import { accounts, calendars, eventLinks, syncMappings, users } from '@calcloak/shared/schema';
import type { AccountResponse } from '@calcloak/shared/types';
import {
  deriveCalendarKindGoogle,
  deriveCalendarKindMicrosoft,
  assertTrustedGraphUrl,
  deriveIsWritableGoogle,
  deriveIsWritableMicrosoft,
  shouldSubscribeWebhook,
} from '@calcloak/shared/calendarHelpers';

import {
  enqueueCalendarRefresh,
  enqueueCleanupAccount,
  enqueueWebhookSubscribe,
  getCalendarRefreshQueue,
  getCleanupAccountQueue,
  getSyncQueue,
  getWebhookSubscribeQueue,
  getWindowRefreshQueue,
  removeUserSync,
  removeUserWindowRefresh,
  scheduleAccountCalendarRefresh,
  removeAccountCalendarRefresh,
} from '@calcloak/engine/sync/queue';
import { createRepository } from '@calcloak/engine/db/repository';
import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { requireActive } from '../middleware/requireActive.js';
import { auditEvent, AuditEventType } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { getRedis } from '@calcloak/shared/redis';
import { requireRedisUrl } from '../lib/redis.js';

const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/userinfo.email', 'openid'];
const MICROSOFT_SCOPES = ['Calendars.ReadWrite', 'offline_access', 'User.Read'];
const MICROSOFT_AUTHORITY = 'https://login.microsoftonline.com/common';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const accountsRouter = new Hono<{ Variables: AppVariables }>();

type AppContext = Context<{ Variables: AppVariables }>;

function getJwtSecret(): Uint8Array {
  const raw = process.env['JWT_SECRET'];
  if (!raw || raw.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }
  return new TextEncoder().encode(raw);
}

function getGoogleRedirectUri(): string {
  const base = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
  return `${base}/v1/accounts/connect/google/callback`;
}

function getMicrosoftRedirectUri(): string {
  const base = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
  return `${base}/v1/accounts/connect/microsoft/callback`;
}

function getWebBaseUrl(): string {
  const url = process.env['WEB_BASE_URL'];
  if (!url) {
    throw new Error('WEB_BASE_URL is not set');
  }
  return url;
}

// Base backoff (ms) used by retryOnTransientNetworkError when the caller does not
// pass one explicitly. Mutable only via _setOAuthRetryBackoffMsForTests below —
// production call sites always rely on the 250ms default.
let oauthRetryBackoffMsOverride: number | undefined;

/**
 * Exported for tests only — overrides the default retry backoff so retry-loop
 * tests don't burn real timers waiting on multi-attempt retries. Pass
 * `undefined` to restore the production default.
 */
export function _setOAuthRetryBackoffMsForTests(ms: number | undefined): void {
  oauthRetryBackoffMsOverride = ms;
}

/**
 * Retries a Google OAuth call up to maxAttempts when it fails with a transient
 * network errno (ECONNRESET/ETIMEDOUT/etc). A transport-level failure means
 * Google almost certainly never received/consumed the one-time code or token,
 * so retrying is safe — non-transient errors (e.g. invalid_grant) are rethrown
 * immediately without retry.
 */
async function retryOnTransientNetworkError<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  backoffMs = oauthRetryBackoffMsOverride ?? 250,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    }
    catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err) || attempt === maxAttempts) {
        throw err;
      }
      logger.warn({ attempt, maxAttempts, code: getErrorCode(err) }, 'Google OAuth: transient network error, retrying');
      await new Promise<void>(resolve => setTimeout(resolve, backoffMs * attempt));
    }
  }
  throw lastErr;
}

// GET /v1/accounts — requires auth + active account
accountsRouter.get('/', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rows = await db
    .select({
      id: accounts.id,
      provider: accounts.provider,
      email: accounts.email,
      status: accounts.status,
      createdAt: accounts.createdAt,
    })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), isNull(accounts.deletedAt)));

  const accountIds = rows.map(r => r.id);
  const calendarCounts = accountIds.length > 0
    ? await db
        .select({ accountId: calendars.accountId, calendarCount: count() })
        .from(calendars)
        .where(inArray(calendars.accountId, accountIds))
        .groupBy(calendars.accountId)
    : [];

  const calendarCountMap = new Map(calendarCounts.map(r => [r.accountId, r.calendarCount]));

  const accountsPayload: AccountResponse[] = rows.map(r => ({
    id: r.id,
    provider: r.provider,
    email: r.email,
    status: r.status,
    createdAt: r.createdAt,
    calendarCount: calendarCountMap.get(r.id) ?? 0,
  }));
  return c.json(accountsPayload);
});

const ALLOWED_REDIRECT_PATHS = ['/setup/accounts', '/accounts'];

// GET /v1/accounts/connect/google — requires auth + active (pending users must not initiate OAuth)
accountsRouter.get('/connect/google', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    throw new Error('Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET');
  }

  const from = c.req.query('from');
  // Onboarding (SetupAccountsPage) calls this endpoint without a `from` param
  // and relies on this default to send it back into the wizard — keep it
  // '/setup/accounts', not '/accounts'.
  const redirectPath
    = typeof from === 'string' && ALLOWED_REDIRECT_PATHS.includes(from)
      ? from
      : '/setup/accounts';

  // Reconnect identity guard: if the client tells us which account it's
  // reconnecting, embed that account's identity in the signed state so the
  // callback can reject a mismatched consent (different Google account).
  const accountIdParam = c.req.query('accountId');
  let expectedProviderAccountId: string | undefined;
  let expectedProviderTenantId: string | undefined;
  if (typeof accountIdParam === 'string' && accountIdParam.length > 0) {
    const db = c.get('db');
    const rows = await db
      .select({ providerAccountId: accounts.providerAccountId, providerTenantId: accounts.providerTenantId })
      .from(accounts)
      .where(and(eq(accounts.id, accountIdParam), eq(accounts.userId, userId), eq(accounts.provider, 'google'), isNull(accounts.deletedAt)));
    const row = rows[0];
    if (!row) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Account not found for reconnect', status: 400 } },
        400,
      );
    }
    if (typeof row.providerAccountId === 'string' && row.providerAccountId.length > 0) {
      expectedProviderAccountId = row.providerAccountId;
    }
    if (typeof row.providerTenantId === 'string' && row.providerTenantId.length > 0) {
      expectedProviderTenantId = row.providerTenantId;
    }
  }

  const jti = randomUUID();
  const secret = getJwtSecret();
  const stateToken = await new SignJWT({
    userId,
    purpose: 'oauth-state',
    redirectPath,
    ...(expectedProviderAccountId !== undefined ? { expectedProviderAccountId } : {}),
    ...(expectedProviderTenantId !== undefined ? { expectedProviderTenantId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .setJti(jti)
    .sign(secret);

  const redis = getRedis(requireRedisUrl());
  await redis.set(`oauth-state:${jti}`, '1', 'EX', 720);

  const oauth2Client = createGoogleOAuthClient(clientId, clientSecret, getGoogleRedirectUri());
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: GOOGLE_SCOPES,
    prompt: 'consent',
    state: stateToken,
  });

  return c.json({ url: authUrl });
});

// GET /v1/accounts/connect/google/callback — public. Parks the result; see parkOAuthCallback.
accountsRouter.get('/connect/google/callback', c => parkOAuthCallback(c, 'google'));

/** Second half of the Google connect flow, run by POST /connect/complete for the signed-in user. */
async function finishGoogleConnect(c: AppContext, code: string, state: string): Promise<Response> {
  // Validate state JWT
  let userId: string;
  let redirectPath: string;
  let jti: string | undefined;
  let expectedProviderAccountId: string | undefined;
  let expectedProviderTenantId: string | undefined;
  try {
    const secret = getJwtSecret();
    const { payload } = await jwtVerify(state, secret);
    if (payload['purpose'] !== 'oauth-state' || typeof payload['userId'] !== 'string') {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid state parameter', status: 400 } },
        400,
      );
    }
    userId = payload['userId'];
    const rawRedirectPath = typeof payload['redirectPath'] === 'string' ? payload['redirectPath'] : '/setup/accounts';
    redirectPath = ALLOWED_REDIRECT_PATHS.includes(rawRedirectPath) ? rawRedirectPath : '/accounts';
    jti = typeof payload['jti'] === 'string' ? payload['jti'] : undefined;
    expectedProviderAccountId = typeof payload['expectedProviderAccountId'] === 'string' ? payload['expectedProviderAccountId'] : undefined;
    expectedProviderTenantId = typeof payload['expectedProviderTenantId'] === 'string' ? payload['expectedProviderTenantId'] : undefined;
  }
  catch (err) {
    logger.warn({ err }, 'Google OAuth: invalid or expired state parameter');
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid or expired state parameter', status: 400 } },
      400,
    );
  }

  // Consume the OAuth state nonce to prevent replay attacks
  if (!jti) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'OAuth state has already been used or has expired', status: 400 } },
      400,
    );
  }
  const redis = getRedis(requireRedisUrl());
  const deleted = await redis.del(`oauth-state:${jti}`);
  if (deleted === 0) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'OAuth state has already been used or has expired', status: 400 } },
      400,
    );
  }

  // Only the Calcloak user who started the flow may finish it (account-linking CSRF).
  if (c.get('user').userId !== userId) {
    logger.warn({ stateUserId: userId }, 'OAuth: state belongs to a different user than the session; rejected');
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_session_mismatch`, 302);
  }

  // Guard: pending_invite users must not complete OAuth (connect is gated to active users only)
  const callbackDb = c.get('db');
  const userStatusRows = await callbackDb
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId));
  if (!userStatusRows[0] || userStatusRows[0].status !== 'active') {
    return c.json(
      { error: { code: ErrorCode.INVITE_REQUIRED, message: 'Account not activated. Redeem an invite code to continue.', status: 403 } },
      403,
    );
  }

  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    throw new Error('Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET');
  }

  const oauth2Client = createGoogleOAuthClient(clientId, clientSecret, getGoogleRedirectUri());
  let tokenResult: { access_token?: string | null; refresh_token?: string | null; expiry_date?: number | null };
  try {
    const res = await retryOnTransientNetworkError(() => oauth2Client.getToken(code));
    tokenResult = res.tokens;
  }
  catch (err) {
    logger.error({ err }, 'Google OAuth: token exchange failed');
    Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'google' } });
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  if (!tokenResult.access_token || !tokenResult.refresh_token) {
    logger.error({ hasAccessToken: !!tokenResult.access_token, hasRefreshToken: !!tokenResult.refresh_token }, 'Google OAuth: missing tokens in response');
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  const googleTokens = tokenResult as { access_token: string; refresh_token: string; expiry_date?: number | null };

  // Fetch user's email
  oauth2Client.setCredentials(googleTokens);
  const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
  let email: string | null | undefined;
  try {
    const userInfoRes = await retryOnTransientNetworkError(() => oauth2.userinfo.get());
    email = userInfoRes.data.email;
  }
  catch (err) {
    logger.error({ err }, 'Google OAuth: userinfo fetch failed');
    Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'google' } });
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }
  if (!email) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Could not retrieve account email from Google', status: 400 } },
      400,
    );
  }

  const encryptedAccessToken = encrypt(googleTokens.access_token);
  const encryptedRefreshToken = encrypt(googleTokens.refresh_token);
  const tokenExpiry
    = googleTokens.expiry_date
      ? Math.floor(googleTokens.expiry_date / 1000)
      : Math.floor(Date.now() / 1000 + 3600);

  // Step 2 (Q2): Capture verified ID-token claims — MANDATORY. No identity = reject the connect.
  // verifyIdToken checks signature against Google's JWKS + validates audience.
  let googleProviderAccountId: string;
  let googleProviderTenantId: string;
  const idToken = (tokenResult as Record<string, unknown>)['id_token'];
  if (typeof idToken === 'string') {
    let sub: string | undefined;
    try {
      const ticket = await oauth2Client.verifyIdToken({ idToken, audience: clientId });
      const payload = ticket.getPayload();
      sub = payload?.sub;
    }
    catch (err) {
      logger.warn({ err }, 'Google OAuth: id_token verification failed — rejecting connect');
      Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'google', phase: 'id_token_verify' } });
      return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=identity_unavailable`, 302);
    }
    if (!sub) {
      return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=identity_unavailable`, 302);
    }
    googleProviderAccountId = sub;
    googleProviderTenantId = ''; // Google has no tenant; empty-string sentinel per Q2
  }
  else {
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=identity_unavailable`, 302);
  }

  // Reconnect identity guard: the state carries an expected identity when the
  // client told us which account it was reconnecting. If the freshly-verified identity
  // doesn't match, the user consented as a DIFFERENT Google account — reject before any
  // account is created/updated.
  if (expectedProviderAccountId !== undefined) {
    const tenantMismatch = expectedProviderTenantId !== undefined && expectedProviderTenantId !== googleProviderTenantId;
    if (expectedProviderAccountId !== googleProviderAccountId || tenantMismatch) {
      logger.warn({ userId }, 'Google OAuth: reconnect identity mismatch — rejecting');
      // Do NOT log the raw provider identity (sub) — userId + provider is enough for the audit trail.
      void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_RECONNECT_MISMATCH, externalSystem: 'google' }, c.get('db'));
      return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=reconnect_account_mismatch`, 302);
    }
  }

  const db = c.get('db');
  const now = new Date().toISOString();
  const accountId = randomUUID();

  // Identity-based locked transaction — serializes concurrent callbacks for the same
  // Google identity. SELECT FOR UPDATE prevents two simultaneous connects from racing.
  // Includes soft-deleted rows: same-user reconnect restores the row; cross-user 409s.
  const upsertResult = await db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.provider, 'google'), eq(accounts.providerTenantId, googleProviderTenantId), eq(accounts.providerAccountId, googleProviderAccountId)))
      .for('update');
    const row = existingRows[0];
    if (row) {
      if (row.userId !== userId) {
        return { conflict: true as const };
      }
      const updated = await tx
        .update(accounts)
        .set({
          email,
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          tokenExpiry,
          deletedAt: null,
          status: 'active',
          updatedAt: now,
        })
        .where(eq(accounts.id, row.id))
        .returning();
      return { account: updated[0] };
    }
    const inserted = await tx
      .insert(accounts)
      .values({
        id: accountId,
        userId,
        provider: 'google',
        email,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        tokenExpiry,
        status: 'active',
        providerAccountId: googleProviderAccountId,
        providerTenantId: googleProviderTenantId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { account: inserted[0] };
  });

  if ('conflict' in upsertResult) {
    return c.json(
      {
        error: {
          code: ErrorCode.ACCOUNT_OWNED_BY_OTHER_USER,
          message:
            'This Google account is already connected to a Calcloak user. If that was you, sign in. If someone else (e.g. a family member), they\'ll need to disconnect it first from their Calcloak settings.',
          status: 409,
        },
      },
      409,
    );
  }

  const upserted = upsertResult.account;
  if (!upserted) {
    throw new Error('Failed to upsert account');
  }

  logger.info({ userId, email, provider: 'google' }, 'Google account connected');
  void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_CONNECTED, externalSystem: 'google', metadata: { accountId: upserted.id } }, db);

  // Fetch and batch-upsert calendar list
  try {
    const calendarApi = google.calendar({ version: 'v3', auth: oauth2Client });
    const calRows: Array<{ id: string; accountId: string; externalId: string; name: string; accessRole: string | null; isWritable: boolean; calendarKind: string; createdAt: string }> = [];
    const calNow = new Date().toISOString();
    const googleAccountEmail = upserted.email;
    let pageToken: string | undefined;
    do {
      const res = await retryOnTransientNetworkError(() => calendarApi.calendarList.list({ pageToken }));
      const items = res.data.items ?? [];
      for (const item of items) {
        if (typeof item.id === 'string') {
          const accessRole = item.accessRole ?? null;
          calRows.push({
            id: randomUUID(),
            accountId: upserted.id,
            externalId: item.id,
            name: item.summary ?? '(no name)',
            accessRole,
            isWritable: deriveIsWritableGoogle(accessRole),
            calendarKind: deriveCalendarKindGoogle(item.id, googleAccountEmail),
            createdAt: calNow,
          });
        }
      }
      pageToken = res.data.nextPageToken ?? undefined;
    }
    while (pageToken);
    if (calRows.length > 0) {
      await db
        .insert(calendars)
        .values(calRows)
        .onConflictDoUpdate({
          target: [calendars.accountId, calendars.externalId],
          set: {
            name: sql`excluded.name`,
            accessRole: sql`excluded.access_role`,
            isWritable: sql`excluded.is_writable`,
            calendarKind: sql`excluded.calendar_kind`,
          },
        });
    }
  }
  catch (err) {
    logger.error({ err }, 'Google OAuth: calendar fetch failed');
    Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'google' } });
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  // Enqueue webhook-subscribe jobs for source calendars (deferred, best-effort)
  const repo = createRepository(db);
  const sourceCalIds = await repo.getSourceCalendarIdsForAccount(upserted.id).catch(() => [] as string[]);
  const webhookQueue = getWebhookSubscribeQueue(process.env['REDIS_URL'] ?? '');
  if (sourceCalIds.length > 0) {
    const sourceCalRows = await db
      .select({ id: calendars.id, isWritable: calendars.isWritable, calendarKind: calendars.calendarKind })
      .from(calendars)
      .where(inArray(calendars.id, sourceCalIds))
      .catch(() => [] as { id: string; isWritable: boolean | null; calendarKind: string | null }[]);
    for (const cal of sourceCalRows) {
      if (!shouldSubscribeWebhook({ isWritable: cal.isWritable, calendarKind: cal.calendarKind })) {
        logger.info({ accountId: upserted.id, calendarId: cal.id, calendarKind: cal.calendarKind }, 'Skipping webhook-subscribe after Google connect: source calendar is read-only or public');
        continue;
      }
      await enqueueWebhookSubscribe(webhookQueue, cal.id, false).catch((err: unknown) => {
        logger.warn({ accountId: upserted.id, calendarId: cal.id, err }, 'Failed to enqueue webhook-subscribe job after Google account connect; renewal job will recover');
      });
    }
  }

  // Schedule daily calendar-refresh for this account — best-effort
  const calRefreshRedisUrl = process.env['REDIS_URL'] ?? '';
  const calRefreshQueue = getCalendarRefreshQueue(calRefreshRedisUrl);
  const calRefreshStagger = (upserted.id.charCodeAt(0) % 4) * 60 * 60 * 1000;
  await scheduleAccountCalendarRefresh(calRefreshQueue, upserted.id, calRefreshStagger).catch((err: unknown) => {
    logger.warn({ accountId: upserted.id, err }, 'Failed to schedule daily calendar-refresh after Google account connect');
  });

  return c.redirect(`${getWebBaseUrl()}${redirectPath}?connected=google`, 302);
}

// GET /v1/accounts/connect/microsoft — requires auth + active (pending users must not initiate OAuth)
accountsRouter.get('/connect/microsoft', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const clientId = process.env['MICROSOFT_CLIENT_ID'];
  const clientSecret = process.env['MICROSOFT_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    throw new Error('Missing MICROSOFT_CLIENT_ID or MICROSOFT_CLIENT_SECRET');
  }

  const from = c.req.query('from');
  // Onboarding (SetupAccountsPage) calls this endpoint without a `from` param
  // and relies on this default to send it back into the wizard — keep it
  // '/setup/accounts', not '/accounts'.
  const redirectPath
    = typeof from === 'string' && ALLOWED_REDIRECT_PATHS.includes(from)
      ? from
      : '/setup/accounts';

  // Reconnect identity guard: if the client tells us which account it's
  // reconnecting, embed that account's identity in the signed state so the
  // callback can reject a mismatched consent (different Microsoft account).
  const accountIdParam = c.req.query('accountId');
  let expectedProviderAccountId: string | undefined;
  let expectedProviderTenantId: string | undefined;
  if (typeof accountIdParam === 'string' && accountIdParam.length > 0) {
    const db = c.get('db');
    const rows = await db
      .select({ providerAccountId: accounts.providerAccountId, providerTenantId: accounts.providerTenantId })
      .from(accounts)
      .where(and(eq(accounts.id, accountIdParam), eq(accounts.userId, userId), eq(accounts.provider, 'microsoft'), isNull(accounts.deletedAt)));
    const row = rows[0];
    if (!row) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Account not found for reconnect', status: 400 } },
        400,
      );
    }
    if (typeof row.providerAccountId === 'string' && row.providerAccountId.length > 0) {
      expectedProviderAccountId = row.providerAccountId;
    }
    if (typeof row.providerTenantId === 'string' && row.providerTenantId.length > 0) {
      expectedProviderTenantId = row.providerTenantId;
    }
  }

  const jti = randomUUID();
  const secret = getJwtSecret();
  const stateToken = await new SignJWT({
    userId,
    purpose: 'oauth-state',
    redirectPath,
    ...(expectedProviderAccountId !== undefined ? { expectedProviderAccountId } : {}),
    ...(expectedProviderTenantId !== undefined ? { expectedProviderTenantId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .setJti(jti)
    .sign(secret);

  const redis = getRedis(requireRedisUrl());
  await redis.set(`oauth-state:${jti}`, '1', 'EX', 720);

  const msalClient = new msal.ConfidentialClientApplication({
    auth: {
      clientId,
      clientSecret,
      authority: MICROSOFT_AUTHORITY,
    },
  });

  const authUrl = await msalClient.getAuthCodeUrl({
    scopes: MICROSOFT_SCOPES,
    redirectUri: getMicrosoftRedirectUri(),
    state: stateToken,
    prompt: 'consent',
  });

  return c.json({ url: authUrl });
});

// GET /v1/accounts/connect/microsoft/callback — public. Parks the result; see parkOAuthCallback.
accountsRouter.get('/connect/microsoft/callback', c => parkOAuthCallback(c, 'microsoft'));

/** Second half of the Microsoft connect flow, run by POST /connect/complete for the signed-in user. */
async function finishMicrosoftConnect(c: AppContext, code: string, state: string): Promise<Response> {
  // Validate state JWT
  let userId: string;
  let redirectPath: string;
  let jti: string | undefined;
  let expectedProviderAccountId: string | undefined;
  let expectedProviderTenantId: string | undefined;
  try {
    const secret = getJwtSecret();
    const { payload } = await jwtVerify(state, secret);
    if (payload['purpose'] !== 'oauth-state' || typeof payload['userId'] !== 'string') {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid state parameter', status: 400 } },
        400,
      );
    }
    userId = payload['userId'];
    const rawRedirectPath = typeof payload['redirectPath'] === 'string' ? payload['redirectPath'] : '/setup/accounts';
    redirectPath = ALLOWED_REDIRECT_PATHS.includes(rawRedirectPath) ? rawRedirectPath : '/accounts';
    jti = typeof payload['jti'] === 'string' ? payload['jti'] : undefined;
    expectedProviderAccountId = typeof payload['expectedProviderAccountId'] === 'string' ? payload['expectedProviderAccountId'] : undefined;
    expectedProviderTenantId = typeof payload['expectedProviderTenantId'] === 'string' ? payload['expectedProviderTenantId'] : undefined;
  }
  catch (err) {
    logger.warn({ err }, 'Microsoft OAuth: invalid or expired state parameter');
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid or expired state parameter', status: 400 } },
      400,
    );
  }

  // Consume the OAuth state nonce to prevent replay attacks
  if (!jti) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'OAuth state has already been used or has expired', status: 400 } },
      400,
    );
  }
  const redis = getRedis(requireRedisUrl());
  const deleted = await redis.del(`oauth-state:${jti}`);
  if (deleted === 0) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'OAuth state has already been used or has expired', status: 400 } },
      400,
    );
  }

  // Only the Calcloak user who started the flow may finish it (account-linking CSRF).
  if (c.get('user').userId !== userId) {
    logger.warn({ stateUserId: userId }, 'OAuth: state belongs to a different user than the session; rejected');
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_session_mismatch`, 302);
  }

  // Guard: pending_invite users must not complete OAuth (connect is gated to active users only)
  const msCallbackDb = c.get('db');
  const msUserStatusRows = await msCallbackDb
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId));
  if (!msUserStatusRows[0] || msUserStatusRows[0].status !== 'active') {
    return c.json(
      { error: { code: ErrorCode.INVITE_REQUIRED, message: 'Account not activated. Redeem an invite code to continue.', status: 403 } },
      403,
    );
  }

  const clientId = process.env['MICROSOFT_CLIENT_ID'];
  const clientSecret = process.env['MICROSOFT_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    throw new Error('Missing MICROSOFT_CLIENT_ID or MICROSOFT_CLIENT_SECRET');
  }

  const msalClient = new msal.ConfidentialClientApplication({
    auth: {
      clientId,
      clientSecret,
      authority: MICROSOFT_AUTHORITY,
    },
  });

  let result: Awaited<ReturnType<typeof msalClient.acquireTokenByCode>>;
  try {
    result = await msalClient.acquireTokenByCode({
      code,
      scopes: MICROSOFT_SCOPES,
      redirectUri: getMicrosoftRedirectUri(),
    });
  }
  catch (err) {
    logger.error({ err }, 'Microsoft OAuth: acquireTokenByCode failed');
    Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'microsoft' } });
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  if (!result) {
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  const accessToken = result.accessToken;
  const tokenExpiry
    = result.expiresOn
      ? Math.floor(result.expiresOn.getTime() / 1000)
      : Math.floor(Date.now() / 1000 + 3600);

  if (!result.idTokenClaims) {
    logger.warn({}, 'Microsoft OAuth: id_token claims missing — rejecting connect');
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=identity_unavailable`, 302);
  }
  const claims = result.idTokenClaims as Record<string, unknown>;
  const emailRaw
    = typeof claims['preferred_username'] === 'string'
      ? claims['preferred_username']
      : typeof claims['email'] === 'string'
        ? claims['email']
        : undefined;
  if (!emailRaw) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Could not retrieve account email from Microsoft', status: 400 } },
      400,
    );
  }
  const email = emailRaw;

  // Step 2 (Q2): Capture verified ID-token claims — MANDATORY. No identity = reject the connect.
  // MSAL already verifies the ID-token signature internally; idTokenClaims is trusted.
  const oid = typeof claims['oid'] === 'string' ? claims['oid'] : undefined;
  const tid = typeof claims['tid'] === 'string' ? claims['tid'] : undefined;
  if (!oid || !tid) {
    logger.warn({ hasOid: !!oid, hasTid: !!tid }, 'Microsoft OAuth: id_token claims missing oid/tid — rejecting connect');
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=identity_unavailable`, 302);
  }
  const msProviderAccountId: string = oid;
  const msProviderTenantId: string = tid;

  // Reconnect identity guard: the state carries an expected identity when the
  // client told us which account it was reconnecting. If the freshly-verified identity
  // doesn't match, the user consented as a DIFFERENT Microsoft account — reject before
  // any account is created/updated.
  if (expectedProviderAccountId !== undefined) {
    const tenantMismatch = expectedProviderTenantId !== undefined && expectedProviderTenantId !== msProviderTenantId;
    if (expectedProviderAccountId !== msProviderAccountId || tenantMismatch) {
      logger.warn({ userId }, 'Microsoft OAuth: reconnect identity mismatch — rejecting');
      // Do NOT log the raw provider identity (oid/tid) — userId + provider is enough for the audit trail.
      void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_RECONNECT_MISMATCH, externalSystem: 'microsoft' }, c.get('db'));
      return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=reconnect_account_mismatch`, 302);
    }
  }

  const encryptedAccessToken = encrypt(accessToken);
  const serializedCache = msalClient.getTokenCache().serialize();
  const encryptedCache = encrypt(serializedCache);

  const db = c.get('db');
  const now = new Date().toISOString();
  const accountId = randomUUID();

  // Identity-based locked transaction — serializes concurrent callbacks for the same
  // Microsoft identity. SELECT FOR UPDATE prevents two simultaneous connects from racing.
  // Includes soft-deleted rows: same-user reconnect restores the row; cross-user 409s.
  const msUpsertResult = await db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.provider, 'microsoft'), eq(accounts.providerTenantId, msProviderTenantId), eq(accounts.providerAccountId, msProviderAccountId)))
      .for('update');
    const row = existingRows[0];
    if (row) {
      if (row.userId !== userId) {
        return { conflict: true as const };
      }
      const updated = await tx
        .update(accounts)
        .set({
          email,
          accessToken: encryptedAccessToken,
          refreshToken: encryptedCache,
          tokenExpiry,
          deletedAt: null,
          status: 'active',
          updatedAt: now,
        })
        .where(eq(accounts.id, row.id))
        .returning();
      return { account: updated[0] };
    }
    const inserted = await tx
      .insert(accounts)
      .values({
        id: accountId,
        userId,
        provider: 'microsoft',
        email,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedCache,
        tokenExpiry,
        status: 'active',
        providerAccountId: msProviderAccountId,
        providerTenantId: msProviderTenantId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { account: inserted[0] };
  });

  if ('conflict' in msUpsertResult) {
    return c.json(
      {
        error: {
          code: ErrorCode.ACCOUNT_OWNED_BY_OTHER_USER,
          message:
            'This Microsoft account is already connected to a Calcloak user. If that was you, sign in. If someone else (e.g. a family member), they\'ll need to disconnect it first from their Calcloak settings.',
          status: 409,
        },
      },
      409,
    );
  }

  const upserted = msUpsertResult.account;
  if (!upserted) {
    throw new Error('Failed to upsert Microsoft account');
  }

  logger.info({ userId, email, provider: 'microsoft' }, 'Microsoft account connected');
  void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_CONNECTED, externalSystem: 'microsoft', metadata: { accountId: upserted.id } }, db);

  // Fetch Microsoft calendar list via Graph API and batch-upsert
  try {
    const msCalRows: Array<{ id: string; accountId: string; externalId: string; name: string; accessRole: string; isWritable: boolean; calendarKind: string; createdAt: string }> = [];
    const msCalNow = new Date().toISOString();
    let nextUrl: string | undefined = 'https://graph.microsoft.com/v1.0/me/calendars';
    do {
      const currentUrl: string = nextUrl;
      const calResponse = await retryOnTransientNetworkError(() => fetch(currentUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }));

      if (!calResponse.ok) {
        throw new Error(`Failed to fetch Microsoft calendars: HTTP ${String(calResponse.status)}`);
      }

      const calData = await calResponse.json() as {
        'value'?: Array<{ id: string; name: string; canEdit?: boolean; isDefaultCalendar?: boolean }>;
        '@odata.nextLink'?: string;
      };

      for (const cal of calData.value ?? []) {
        const accessRole = cal.canEdit === true ? 'writer' : 'reader';
        msCalRows.push({
          id: randomUUID(),
          accountId: upserted.id,
          externalId: cal.id,
          name: cal.name,
          accessRole,
          isWritable: deriveIsWritableMicrosoft(cal.canEdit),
          calendarKind: deriveCalendarKindMicrosoft(cal.name, cal.canEdit, cal.isDefaultCalendar),
          createdAt: msCalNow,
        });
      }

      if (calData['@odata.nextLink']) {
        assertTrustedGraphUrl(calData['@odata.nextLink']);
        nextUrl = calData['@odata.nextLink'];
      }
      else {
        nextUrl = undefined;
      }
    }
    while (nextUrl);
    if (msCalRows.length > 0) {
      await db
        .insert(calendars)
        .values(msCalRows)
        .onConflictDoUpdate({
          target: [calendars.accountId, calendars.externalId],
          set: {
            name: sql`excluded.name`,
            accessRole: sql`excluded.access_role`,
            isWritable: sql`excluded.is_writable`,
            calendarKind: sql`excluded.calendar_kind`,
          },
        });
    }
  }
  catch (err) {
    logger.error({ err }, 'Microsoft OAuth: calendar list fetch failed');
    Sentry.captureException(err, { tags: { route: 'oauth-callback', provider: 'microsoft' } });
    return c.redirect(`${getWebBaseUrl()}${redirectPath}?error=oauth_failed`, 302);
  }

  // Enqueue webhook-subscribe jobs for source calendars (deferred, best-effort)
  const msRepo = createRepository(db);
  const msSourceCalIds = await msRepo.getSourceCalendarIdsForAccount(upserted.id).catch(() => [] as string[]);
  const msWebhookQueue = getWebhookSubscribeQueue(process.env['REDIS_URL'] ?? '');
  if (msSourceCalIds.length > 0) {
    const msSourceCalRows = await db
      .select({ id: calendars.id, isWritable: calendars.isWritable, calendarKind: calendars.calendarKind })
      .from(calendars)
      .where(inArray(calendars.id, msSourceCalIds))
      .catch(() => [] as { id: string; isWritable: boolean | null; calendarKind: string | null }[]);
    for (const cal of msSourceCalRows) {
      if (!shouldSubscribeWebhook({ isWritable: cal.isWritable, calendarKind: cal.calendarKind })) {
        logger.info({ accountId: upserted.id, calendarId: cal.id, calendarKind: cal.calendarKind }, 'Skipping webhook-subscribe after Microsoft connect: source calendar is read-only or public');
        continue;
      }
      await enqueueWebhookSubscribe(msWebhookQueue, cal.id, false).catch((err: unknown) => {
        logger.warn({ accountId: upserted.id, calendarId: cal.id, err }, 'Failed to enqueue webhook-subscribe job after Microsoft account connect; renewal job will recover');
      });
    }
  }

  // Schedule daily calendar-refresh for this account — best-effort
  const msCalRefreshRedisUrl = process.env['REDIS_URL'] ?? '';
  const msCalRefreshQueue = getCalendarRefreshQueue(msCalRefreshRedisUrl);
  const msCalRefreshStagger = (upserted.id.charCodeAt(0) % 4) * 60 * 60 * 1000;
  await scheduleAccountCalendarRefresh(msCalRefreshQueue, upserted.id, msCalRefreshStagger).catch((err: unknown) => {
    logger.warn({ accountId: upserted.id, err }, 'Failed to schedule daily calendar-refresh after Microsoft account connect');
  });

  return c.redirect(`${getWebBaseUrl()}${redirectPath}?connected=microsoft`, 302);
}

// ─── Finishing an OAuth connect flow ─────────────────────────────────────────
//
// The provider redirects the browser to the public callback, which carries no Calcloak
// session (the session cookie is SameSite=Strict and may live on the web host behind a
// proxy). So the callback only parks `code` + `state` for a few minutes and sends the
// browser back to the web app, which finishes the flow with an authenticated call. The
// finish step rejects the flow unless the session user is the one who started it, so a
// victim who completes consent on an attacker's link can't attach their account to the
// attacker's Calcloak user.

const OAUTH_PENDING_TTL_SECONDS = 600;

type OAuthProvider = 'google' | 'microsoft';

interface PendingOAuth {
  provider: OAuthProvider;
  code: string;
  state: string;
}

/** redirectPath from the (not yet verified) state; whitelisted, so it can't become an open redirect. */
function unverifiedRedirectPath(state: string): string {
  try {
    const payload = JSON.parse(Buffer.from(state.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    const path = payload['redirectPath'];
    return typeof path === 'string' && ALLOWED_REDIRECT_PATHS.includes(path) ? path : '/setup/accounts';
  }
  catch {
    return '/setup/accounts';
  }
}

async function parkOAuthCallback(c: AppContext, provider: OAuthProvider): Promise<Response> {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const providerError = c.req.query('error');
  logger.info({ provider, hasCode: !!code, hasState: !!state, providerError }, 'OAuth callback received');

  if (providerError) {
    return c.redirect(`${getWebBaseUrl()}/setup/accounts?error=oauth_cancelled`, 302);
  }
  if (!state) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Missing state parameter', status: 400 } },
      400,
    );
  }
  if (!code) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Missing code parameter', status: 400 } },
      400,
    );
  }

  const pendingId = randomUUID();
  const pending: PendingOAuth = { provider, code, state };
  const redis = getRedis(requireRedisUrl());
  await redis.set(`oauth-pending:${pendingId}`, JSON.stringify(pending), 'EX', OAUTH_PENDING_TTL_SECONDS);
  return c.redirect(`${getWebBaseUrl()}${unverifiedRedirectPath(state)}?pending=${pendingId}`, 302);
}

// POST /v1/accounts/connect/complete — requires auth. Body: { pending }.
// Returns { location } for the browser to go to (…?connected=… or …?error=…).
accountsRouter.post('/connect/complete', authMiddleware, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  }
  catch {
    body = null;
  }
  const pendingId = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['pending'] : undefined;
  if (typeof pendingId !== 'string' || !/^[0-9a-f-]{36}$/i.test(pendingId)) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'pending is required', status: 400 } },
      400,
    );
  }

  // GETDEL: a parked callback can be finished once.
  const redis = getRedis(requireRedisUrl());
  const raw = await redis.getdel(`oauth-pending:${pendingId}`);
  if (!raw) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'OAuth connection expired or already finished. Start it again.', status: 400 } },
      400,
    );
  }
  const pending = JSON.parse(raw) as PendingOAuth;

  const res = pending.provider === 'google'
    ? await finishGoogleConnect(c, pending.code, pending.state)
    : await finishMicrosoftConnect(c, pending.code, pending.state);

  if (res.status >= 300 && res.status < 400) {
    return c.json({ location: res.headers.get('location') ?? `${getWebBaseUrl()}/accounts` });
  }
  return res;
});

// POST /v1/accounts/:accountId/cleanup — requires auth + active account
accountsRouter.post('/:accountId/cleanup', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const accountId = c.req.param('accountId');
  const db = c.get('db');

  // Verify account exists, belongs to this user, and has not been soft-deleted
  const rows = await db
    .select({ id: accounts.id, userId: accounts.userId, provider: accounts.provider })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), isNull(accounts.deletedAt)));

  const account = rows[0];
  if (!account) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Account not found', status: 404 } },
      404,
    );
  }

  if (account.userId !== userId) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: 'Access denied', status: 403 } },
      403,
    );
  }

  // Soft-delete the account synchronously before enqueuing so the row is
  // immediately invisible to list endpoints on any subsequent request.
  await db
    .update(accounts)
    .set({ deletedAt: new Date().toISOString() })
    .where(eq(accounts.id, accountId));

  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getCleanupAccountQueue(redisUrl);
  await enqueueCleanupAccount(queue, accountId, userId);

  void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_DISCONNECTED, externalSystem: account.provider, metadata: { accountId } }, db);
  return c.json({ message: 'Cleanup started. Busy blocks will be removed shortly.' }, 202);
});

// POST /v1/accounts/:accountId/refresh-calendars — requires auth + active account
accountsRouter.post('/:accountId/refresh-calendars', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const accountId = c.req.param('accountId');
  const db = c.get('db');

  // Verify account exists, belongs to this user, and has not been soft-deleted
  const rows = await db
    .select({ id: accounts.id, userId: accounts.userId, provider: accounts.provider })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), isNull(accounts.deletedAt)));

  const account = rows[0];
  if (!account) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Account not found', status: 404 } },
      404,
    );
  }

  if (account.userId !== userId) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: 'Access denied', status: 403 } },
      403,
    );
  }

  void auditEvent(c, { userId, eventType: AuditEventType.ACCOUNT_REFRESHED, externalSystem: account.provider, metadata: { accountId } }, db);

  const redisUrl = process.env['REDIS_URL'] ?? '';
  const calRefreshQ = getCalendarRefreshQueue(redisUrl);
  await enqueueCalendarRefresh(calRefreshQ, accountId, { priority: 1 });

  return c.json({ message: 'Calendar refresh queued.' }, 202);
});

// DELETE /v1/accounts/:accountId — requires auth + active account
accountsRouter.delete('/:accountId', authMiddleware, requireActive, async (c) => {
  const { userId } = c.get('user');
  const accountId = c.req.param('accountId');
  const db = c.get('db');

  // Verify account exists, is not soft-deleted, and belongs to this user
  const rows = await db
    .select({ id: accounts.id, userId: accounts.userId, provider: accounts.provider })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), isNull(accounts.deletedAt)));

  const account = rows[0];
  if (!account) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Account not found', status: 404 } },
      404,
    );
  }

  if (account.userId !== userId) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: 'Access denied', status: 403 } },
      403,
    );
  }

  logger.warn({ userId, accountId }, 'Deleting account — orphaned busy blocks may remain in provider calendars');

  // Cascade delete: event_links → sync_mappings → calendars → accounts
  const accountCalendarsSubquery = db
    .select({ id: calendars.id })
    .from(calendars)
    .where(eq(calendars.accountId, accountId));

  // 1. event_links (references sync_mappings — both source- and destination-side)
  await db
    .delete(eventLinks)
    .where(
      inArray(
        eventLinks.syncMappingId,
        db.select({ id: syncMappings.id }).from(syncMappings).where(
          or(
            inArray(syncMappings.sourceCalendarId, accountCalendarsSubquery),
            inArray(syncMappings.destinationCalendarId, accountCalendarsSubquery),
          ),
        ),
      ),
    );

  // 2. sync_mappings (both source- and destination-side)
  await db
    .delete(syncMappings)
    .where(
      or(
        inArray(syncMappings.sourceCalendarId, accountCalendarsSubquery),
        inArray(syncMappings.destinationCalendarId, accountCalendarsSubquery),
      ),
    );

  // 3. calendars
  await db
    .delete(calendars)
    .where(eq(calendars.accountId, accountId));

  // 4. account
  await db
    .delete(accounts)
    .where(eq(accounts.id, accountId));

  // Check if user has any remaining sync mappings; remove BullMQ job if not
  const userCalendarsSubquery = db
    .select({ id: calendars.id })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(eq(accounts.userId, userId));

  const remainingMappings = await db
    .select({ id: syncMappings.id })
    .from(syncMappings)
    .where(
      and(
        isNull(syncMappings.deletedAt),
        or(
          inArray(syncMappings.sourceCalendarId, userCalendarsSubquery),
          inArray(syncMappings.destinationCalendarId, userCalendarsSubquery),
        ),
      ),
    );

  if (remainingMappings.length === 0) {
    const redisUrl = process.env['REDIS_URL'] ?? '';
    const queue = getSyncQueue(redisUrl);
    await removeUserSync(queue, userId);

    const windowRefreshQueue = getWindowRefreshQueue(redisUrl);
    await removeUserWindowRefresh(windowRefreshQueue, userId);
  }

  // Remove the daily calendar-refresh scheduler for this account
  const delCalRefreshRedisUrl = process.env['REDIS_URL'] ?? '';
  const delCalRefreshQueue = getCalendarRefreshQueue(delCalRefreshRedisUrl);
  await removeAccountCalendarRefresh(delCalRefreshQueue, accountId).catch((err: unknown) => {
    logger.warn({ accountId, err }, 'Failed to remove calendar-refresh scheduler on account delete');
  });

  void auditEvent(c, { userId, eventType: AuditEventType.OAUTH_DISCONNECTED, externalSystem: account.provider, metadata: { accountId } }, db);
  return c.body(null, 204);
});
