import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { accounts, calendars, eventLinks, notifications, sessions, syncHistory, syncMappings, users } from '@calcloak/shared/schema';
import type { UserResponse } from '@calcloak/shared/types';

import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { requireActive } from '../middleware/requireActive.js';
import { checkRedisRateLimit } from '../middleware/rateLimit.js';
import { auditEvent, AuditEventType } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { getRedis } from '@calcloak/shared/redis';
import { createRepository } from '@calcloak/engine/db/repository';
import { enqueueCleanupAccount, getCleanupAccountQueue } from '@calcloak/engine/sync/queue';
import { requireRedisUrl } from '../lib/redis.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const usersRouter = new Hono<{ Variables: AppVariables }>();

// All /users routes require authentication
usersRouter.use('*', authMiddleware);

// GET /v1/users/me
usersRouter.get('/me', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rows = await db
    .select()
    .from(users)
    .where(eq(users.id, userId));

  const user = rows[0];
  if (!user) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'User not found', status: 404 } },
      404,
    );
  }

  const userPayload: UserResponse = {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    locale: user.locale,
    role: user.role,
    status: user.status,
    emailVerified: user.emailVerified,
    createdAt: user.createdAt,
  };
  return c.json(userPayload);
});

// PATCH /v1/users/me — requires active account
usersRouter.patch('/me', requireActive, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  }
  catch (err) {
    logger.warn({ err, bodyLength: c.req.header('Content-Length') }, 'users/me PATCH: invalid JSON body');
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid JSON body', status: 400 } },
      400,
    );
  }

  if (typeof body !== 'object' || body === null) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Request body must be an object', status: 400 } },
      400,
    );
  }

  const typedBody = body as Record<string, unknown>;
  const { displayName, locale } = typedBody;

  if ('displayName' in typedBody && displayName !== null && typeof displayName !== 'string') {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'displayName is required and must be a string', status: 400 } },
      400,
    );
  }

  const SUPPORTED_LOCALES = ['en-US', 'pt-BR'];
  if ('locale' in typedBody && locale !== null && (typeof locale !== 'string' || !SUPPORTED_LOCALES.includes(locale))) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'locale must be one of: en-US, pt-BR', status: 422 } },
      422,
    );
  }

  if (!('displayName' in typedBody) && !('locale' in typedBody)) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Request body must include at least one updatable field', status: 400 } },
      400,
    );
  }

  const { userId } = c.get('user');
  const db = c.get('db');
  const now = new Date().toISOString();

  const updates: Partial<typeof users.$inferInsert> = { updatedAt: now };
  if ('displayName' in typedBody) {
    updates.displayName = (displayName as string | null) ?? null;
  }
  if ('locale' in typedBody) {
    updates.locale = (locale as string | null) ?? null;
  }

  const updated = await db
    .update(users)
    .set(updates)
    .where(eq(users.id, userId))
    .returning();

  const user = updated[0];
  if (!user) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'User not found', status: 404 } },
      404,
    );
  }

  const patchPayload: UserResponse = {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    locale: user.locale,
    role: user.role,
    status: user.status,
    emailVerified: user.emailVerified,
    createdAt: user.createdAt,
  };
  return c.json(patchPayload);
});

// GET /v1/users/me/export — data portability / right of access
// No re-auth required: DELETE /me is also session-only; we mirror that posture.
// eventLinks and syncHistory rows are intentionally unbounded for portability completeness;
// DoS risk is bounded by the per-user rate limit below instead.
usersRouter.get('/me/export', requireActive, async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const redis = getRedis(requireRedisUrl());
  const allowed = await checkRedisRateLimit(redis, `ratelimit:data-export:${userId}`, 5, 60);
  if (!allowed) {
    c.header('Retry-After', '60');
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests', status: 429 } },
      429,
    );
  }

  // Profile — explicit columns only, never passwordHash
  const userRows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      locale: users.locale,
      role: users.role,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const user = userRows[0];
  if (!user) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'User not found', status: 404 } },
      404,
    );
  }

  // Accounts — never accessToken, refreshToken, tokenExpiry
  const accountRows = await db
    .select({
      id: accounts.id,
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
      providerTenantId: accounts.providerTenantId,
      email: accounts.email,
      status: accounts.status,
      createdAt: accounts.createdAt,
      updatedAt: accounts.updatedAt,
      deletedAt: accounts.deletedAt,
    })
    .from(accounts)
    .where(eq(accounts.userId, userId));

  const accountIds = accountRows.map(a => a.id);

  // Calendars
  const calendarRows = accountIds.length > 0
    ? await db
        .select({
          id: calendars.id,
          accountId: calendars.accountId,
          externalId: calendars.externalId,
          name: calendars.name,
          accessRole: calendars.accessRole,
          isWritable: calendars.isWritable,
          calendarKind: calendars.calendarKind,
          lastSyncedAt: calendars.lastSyncedAt,
          createdAt: calendars.createdAt,
          deletedAt: calendars.deletedAt,
        })
        .from(calendars)
        .where(inArray(calendars.accountId, accountIds))
    : [];

  const calendarIds = calendarRows.map(cal => cal.id);

  // Sync mappings — exclude reverseSyncToken (internal sync cursor).
  // Use or(source, destination) so destination-only calendars are included (complete export).
  const syncMappingRows = calendarIds.length > 0
    ? await db
        .select({
          id: syncMappings.id,
          name: syncMappings.name,
          sourceCalendarId: syncMappings.sourceCalendarId,
          destinationCalendarId: syncMappings.destinationCalendarId,
          bidirectional: syncMappings.bidirectional,
          busyBlockType: syncMappings.busyBlockType,
          pausedAt: syncMappings.pausedAt,
          pausedReason: syncMappings.pausedReason,
          createdAt: syncMappings.createdAt,
          deletedAt: syncMappings.deletedAt,
        })
        .from(syncMappings)
        .where(or(inArray(syncMappings.sourceCalendarId, calendarIds), inArray(syncMappings.destinationCalendarId, calendarIds)))
    : [];

  const syncMappingIds = syncMappingRows.map(m => m.id);

  // Event links
  const eventLinkRows = syncMappingIds.length > 0
    ? await db
        .select({
          id: eventLinks.id,
          syncMappingId: eventLinks.syncMappingId,
          sourceEventId: eventLinks.sourceEventId,
          destinationEventId: eventLinks.destinationEventId,
          sourceStart: eventLinks.sourceStart,
          sourceEnd: eventLinks.sourceEnd,
          sourceStatus: eventLinks.sourceStatus,
          recurringEventId: eventLinks.recurringEventId,
          direction: eventLinks.direction,
          createdAt: eventLinks.createdAt,
          updatedAt: eventLinks.updatedAt,
        })
        .from(eventLinks)
        .where(inArray(eventLinks.syncMappingId, syncMappingIds))
    : [];

  // Sync history
  const syncHistoryRows = syncMappingIds.length > 0
    ? await db
        .select({
          id: syncHistory.id,
          syncMappingId: syncHistory.syncMappingId,
          direction: syncHistory.direction,
          trigger: syncHistory.trigger,
          eventsProcessed: syncHistory.eventsProcessed,
          eventsCreated: syncHistory.eventsCreated,
          eventsUpdated: syncHistory.eventsUpdated,
          eventsDeleted: syncHistory.eventsDeleted,
          outcome: syncHistory.outcome,
          errorSummary: syncHistory.errorSummary,
          startedAt: syncHistory.startedAt,
          completedAt: syncHistory.completedAt,
        })
        .from(syncHistory)
        .where(inArray(syncHistory.syncMappingId, syncMappingIds))
    : [];

  // Notifications
  const notificationRows = await db
    .select({
      id: notifications.id,
      severity: notifications.severity,
      title: notifications.title,
      description: notifications.description,
      actionLabel: notifications.actionLabel,
      actionUrl: notifications.actionUrl,
      params: notifications.params,
      readAt: notifications.readAt,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(eq(notifications.userId, userId));

  // Sessions — metadata only, no token hash stored in schema
  const sessionRows = await db
    .select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(eq(sessions.userId, userId));

  void auditEvent(c, { userId, eventType: AuditEventType.USER_DATA_EXPORTED }, db);

  // Explicit application-layer projection — defence-in-depth on top of the SQL column select.
  // If the SQL query is ever changed to select(*), these picks prevent secrets leaking.
  const payload = {
    exportedAt: new Date().toISOString(),
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      locale: user.locale,
      role: user.role,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
    accounts: accountRows.map(a => ({
      id: a.id,
      provider: a.provider,
      providerAccountId: a.providerAccountId,
      providerTenantId: a.providerTenantId,
      email: a.email,
      status: a.status,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      deletedAt: a.deletedAt,
    })),
    calendars: calendarRows.map(cal => ({
      id: cal.id,
      accountId: cal.accountId,
      externalId: cal.externalId,
      name: cal.name,
      accessRole: cal.accessRole,
      isWritable: cal.isWritable,
      calendarKind: cal.calendarKind,
      lastSyncedAt: cal.lastSyncedAt,
      createdAt: cal.createdAt,
      deletedAt: cal.deletedAt,
    })),
    syncMappings: syncMappingRows.map(m => ({
      id: m.id,
      name: m.name,
      sourceCalendarId: m.sourceCalendarId,
      destinationCalendarId: m.destinationCalendarId,
      bidirectional: m.bidirectional,
      busyBlockType: m.busyBlockType,
      pausedAt: m.pausedAt,
      pausedReason: m.pausedReason,
      createdAt: m.createdAt,
      deletedAt: m.deletedAt,
    })),
    eventLinks: eventLinkRows,
    syncHistory: syncHistoryRows,
    notifications: notificationRows,
    sessions: sessionRows,
  };

  c.header('Content-Disposition', `attachment; filename="calcloak-data-export-${userId}.json"`);
  return c.json(payload);
});

// DELETE /v1/users/me — blocks are removed by cleanup-account jobs; the engine deletes the user row after the last one.
usersRouter.delete('/me', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rows = await db
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId));

  const user = rows[0];
  if (!user) {
    // Deletion already completed — a retried DELETE is a no-op success.
    return c.body(null, 204);
  }

  if (user.status !== 'active' && user.status !== 'deleting') {
    return c.json(
      { error: { code: ErrorCode.INVITE_REQUIRED, message: 'Account not activated. Redeem an invite code to continue.', status: 403 } },
      403,
    );
  }

  const now = new Date().toISOString();
  const userCalendars = db
    .select({ id: calendars.id })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(eq(accounts.userId, userId));

  const isFirstRequest = await db.transaction(async (tx) => {
    const marked = await tx
      .update(users)
      .set({ status: 'deleting', updatedAt: now })
      .where(and(eq(users.id, userId), eq(users.status, 'active')))
      .returning({ id: users.id });

    // Stop syncing so no new busy blocks are created while cleanup removes the existing ones.
    await tx
      .update(syncMappings)
      .set({ pausedAt: now, pausedReason: 'user' })
      .where(
        and(
          isNull(syncMappings.pausedAt),
          or(
            inArray(syncMappings.sourceCalendarId, userCalendars),
            inArray(syncMappings.destinationCalendarId, userCalendars),
          ),
        ),
      );

    await tx.delete(sessions).where(eq(sessions.userId, userId));
    return marked.length > 0;
  });

  // Includes soft-deleted accounts whose disconnect cleanup has not finished yet.
  const accountRows = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.userId, userId));

  if (isFirstRequest) {
    logger.info({ userId, accountCount: accountRows.length }, 'User deletion requested');
    // userId is set null by FK once the user row is deleted, so write it null up front
    void auditEvent(c, { userId: null, eventType: AuditEventType.USER_DELETED, metadata: { deletedUserId: userId, accountCount: accountRows.length } }, db);
  }

  if (accountRows.length === 0) {
    await createRepository(db).finalizeUserDeletion(userId);
    return c.body(null, 204);
  }

  // Re-enqueued on every retry: deduplicated while in flight, and recovers lost jobs.
  const queue = getCleanupAccountQueue(process.env['REDIS_URL'] ?? '');
  for (const account of accountRows) {
    await enqueueCleanupAccount(queue, account.id, userId);
  }

  return c.json({ message: 'Account deletion started. Busy blocks are being removed and your data will be deleted shortly.' }, 202);
});
