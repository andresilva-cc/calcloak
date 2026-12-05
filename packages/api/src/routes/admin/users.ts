import { asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { accounts, calendars, syncHistory, syncMappings, users } from '@calcloak/shared/schema';

import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';
import { AuditEventType, auditEvent } from '../../lib/audit.js';
import { buildApprovalEmail } from '../../email/render.js';
import { sendEmail } from '@calcloak/shared/email';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const adminUsersRouter = new Hono<{ Variables: AppVariables }>();

adminUsersRouter.use('*', authMiddleware);
adminUsersRouter.use('*', requireAdmin);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function escapeLikePattern(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

// GET /v1/admin/users?email=&status=&limit=&offset=
adminUsersRouter.get('/', async (c) => {
  const db = c.get('db');
  const adminId = c.get('user').userId;
  const emailParam = c.req.query('email');
  const statusParam = c.req.query('status');
  const limitParam = c.req.query('limit');
  const offsetParam = c.req.query('offset');

  const limit = Math.min(
    limitParam ? (parseInt(limitParam, 10) || DEFAULT_LIMIT) : DEFAULT_LIMIT,
    MAX_LIMIT,
  );
  const offset = offsetParam ? (parseInt(offsetParam, 10) || 0) : 0;

  // Build WHERE: combine email ILIKE and status eq when provided
  const emailWhere = emailParam ? ilike(users.email, `%${escapeLikePattern(emailParam)}%`) : undefined;
  const statusWhere = statusParam ? eq(users.status, statusParam) : undefined;
  const whereClause = emailWhere && statusWhere
    ? sql`${emailWhere} AND ${statusWhere}`
    : (emailWhere ?? statusWhere);

  // pending_invite queue: oldest-first so the admin approves the longest-waiting first
  const orderBy = statusParam === 'pending_invite' ? asc(users.createdAt) : desc(users.createdAt);

  // Fetch limit+1 to determine hasMore
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      role: users.role,
      status: users.status,
      createdAt: users.createdAt,
      accountCount: sql<number>`(
        SELECT COUNT(*)::int FROM accounts WHERE accounts.user_id = users.id
      )`,
      syncMappingCount: sql<number>`(
        SELECT COUNT(*)::int FROM sync_mappings
        WHERE sync_mappings.source_calendar_id IN (
          SELECT calendars.id FROM calendars
          INNER JOIN accounts ON calendars.account_id = accounts.id
          WHERE accounts.user_id = users.id
        )
        AND sync_mappings.deleted_at IS NULL
      )`,
    })
    .from(users)
    .where(whereClause)
    .orderBy(orderBy)
    .limit(limit + 1)
    .offset(offset);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  void auditEvent(c, {
    userId: adminId,
    eventType: AuditEventType.ADMIN_USERS_LISTED,
    metadata: { adminId, email: emailParam ?? null, status: statusParam ?? null, limit, offset },
  }, db);

  return c.json({
    users: page.map(r => ({
      id: r.id,
      email: r.email,
      displayName: r.displayName,
      role: r.role,
      status: r.status,
      createdAt: r.createdAt,
      accountCount: Number(r.accountCount),
      syncMappingCount: Number(r.syncMappingCount),
    })),
    hasMore,
    limit,
    offset,
  });
});

// GET /v1/admin/users/:id
adminUsersRouter.get('/:id', async (c) => {
  const db = c.get('db');
  const userId = c.req.param('id');
  const adminId = c.get('user').userId;

  const userRows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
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
      email: accounts.email,
      status: accounts.status,
      createdAt: accounts.createdAt,
      deletedAt: accounts.deletedAt,
    })
    .from(accounts)
    .where(eq(accounts.userId, userId));

  const accountIds = accountRows.map(a => a.id);

  // Calendars — never syncToken
  const calendarRows = accountIds.length > 0
    ? await db
        .select({
          id: calendars.id,
          accountId: calendars.accountId,
          name: calendars.name,
          calendarKind: calendars.calendarKind,
          isWritable: calendars.isWritable,
          createdAt: calendars.createdAt,
        })
        .from(calendars)
        .where(inArray(calendars.accountId, accountIds))
    : [];

  const calendarIds = calendarRows.map(cal => cal.id);

  // Sync mappings — never reverseSyncToken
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
        .where(
          or(
            inArray(syncMappings.sourceCalendarId, calendarIds),
            inArray(syncMappings.destinationCalendarId, calendarIds),
          ),
        )
    : [];

  const syncMappingIds = syncMappingRows.map(m => m.id);

  // Sync history — last 20 rows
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
        .orderBy(desc(syncHistory.startedAt))
        .limit(20)
    : [];

  void auditEvent(c, {
    userId: adminId,
    eventType: AuditEventType.ADMIN_USER_VIEWED,
    metadata: { viewedUserId: userId },
  }, db);

  // Explicit application-layer projection — defence-in-depth on top of SQL column selects.
  return c.json({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
    accounts: accountRows.map(a => ({
      id: a.id,
      provider: a.provider,
      email: a.email,
      status: a.status,
      createdAt: a.createdAt,
      deletedAt: a.deletedAt,
    })),
    calendars: calendarRows.map(cal => ({
      id: cal.id,
      accountId: cal.accountId,
      name: cal.name,
      calendarKind: cal.calendarKind,
      isWritable: cal.isWritable,
      createdAt: cal.createdAt,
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
    syncHistory: syncHistoryRows,
  });
});

// POST /v1/admin/users/:id/approve
// Flips pending_invite → active; idempotent if already active.
// Audits ADMIN_USER_APPROVED; fires approval email on genuine transition only.
adminUsersRouter.post('/:id/approve', async (c) => {
  const db = c.get('db');
  const adminId = c.get('user').userId;
  const targetId = c.req.param('id');

  const now = new Date().toISOString();

  // Single conditional UPDATE — only flips when status is exactly 'pending_invite'.
  // Atomically prevents double-email under concurrent requests.
  const updated = await db
    .update(users)
    .set({ status: 'active', updatedAt: now })
    .where(sql`${users.id} = ${targetId} AND ${users.status} = 'pending_invite'`)
    .returning({ id: users.id, email: users.email, locale: users.locale });

  const transitioned = updated[0] ?? null;

  if (transitioned !== null) {
    // Genuine pending → active transition
    void auditEvent(c, {
      userId: adminId,
      eventType: AuditEventType.ADMIN_USER_APPROVED,
      metadata: { targetUserId: targetId },
    }, db);

    const approval = buildApprovalEmail(transitioned.locale, {
      appUrl: `${process.env['WEB_BASE_URL'] ?? ''}/login`,
    });
    void sendEmail({ to: transitioned.email, subject: approval.subject, react: approval.react });

    return c.json({
      user: {
        id: transitioned.id,
        email: transitioned.email,
        status: 'active',
      },
    });
  }

  // No row updated — either already active (idempotent) or user doesn't exist
  const existing = await db
    .select({ id: users.id, email: users.email, status: users.status })
    .from(users)
    .where(eq(users.id, targetId));

  const user = existing[0];
  if (!user) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'User not found', status: 404 } },
      404,
    );
  }

  // Already active — idempotent 200, no email
  return c.json({
    user: {
      id: user.id,
      email: user.email,
      status: user.status,
    },
  });
});
