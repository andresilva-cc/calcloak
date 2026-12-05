import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { notifications } from '@calcloak/shared/schema';
import { NOTIFICATION_DESCRIPTION_MAX_LEN } from '@calcloak/shared/types';
import type { NotificationsListResponse } from '@calcloak/shared/types';

import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { requireActive } from '../middleware/requireActive.js';
import { logger } from '../lib/logger.js';

export const NOTIFICATIONS_PAGE_LIMIT = 50;
const NOTIFICATIONS_OFFSET_MAX = 10_000;

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const notificationsRouter = new Hono<{ Variables: AppVariables }>();

// All /notifications routes require authentication + active account
notificationsRouter.use('*', authMiddleware);
notificationsRouter.use('*', requireActive);

// GET /v1/notifications — requires auth
// Query params: unread (boolean, optional), offset (integer, default 0)
notificationsRouter.get('/', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');
  const unreadOnly = c.req.query('unread') === 'true';

  const offsetRaw = parseInt(c.req.query('offset') ?? '0', 10);
  const offset = Math.min(Number.isNaN(offsetRaw) || offsetRaw < 0 ? 0 : offsetRaw, NOTIFICATIONS_OFFSET_MAX);

  const listWhere = unreadOnly
    ? and(eq(notifications.userId, userId), isNull(notifications.readAt))
    : eq(notifications.userId, userId);

  const [rows, countRows] = await Promise.all([
    db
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
      .where(listWhere)
      .orderBy(desc(notifications.createdAt))
      .limit(NOTIFICATIONS_PAGE_LIMIT + 1)
      .offset(offset),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(notifications)
      .where(and(eq(notifications.userId, userId), isNull(notifications.readAt))),
  ]);

  const unreadCount = Number(countRows[0]?.count ?? 0);
  const hasMore = rows.length > NOTIFICATIONS_PAGE_LIMIT;
  const page = hasMore ? rows.slice(0, NOTIFICATIONS_PAGE_LIMIT) : rows;

  const notificationsPayload: NotificationsListResponse = {
    notifications: page.map((r) => {
      let parsedParams: Record<string, string> | null = null;
      if (r.params != null) {
        try {
          parsedParams = JSON.parse(r.params) as Record<string, string>;
        }
        catch (err) {
          logger.warn({ err, notificationId: r.id }, 'notifications: failed to parse params JSON');
          parsedParams = null;
        }
      }
      return {
        id: r.id,
        severity: r.severity as 'error' | 'warning' | 'info',
        title: r.title,
        description: r.description.slice(0, NOTIFICATION_DESCRIPTION_MAX_LEN),
        actionLabel: r.actionLabel ?? null,
        actionUrl: r.actionUrl ?? null,
        params: parsedParams,
        readAt: r.readAt ? r.readAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      };
    }),
    unreadCount,
    hasMore,
    offset,
  };
  return c.json(notificationsPayload);
});

// POST /v1/notifications/read-all
notificationsRouter.post('/read-all', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));

  return c.body(null, 204);
});

// DELETE /v1/notifications — bulk delete all notifications for the authenticated user
notificationsRouter.delete('/', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  await db
    .delete(notifications)
    .where(eq(notifications.userId, userId));

  return c.body(null, 204);
});

// PATCH /v1/notifications/:id/read — requires auth
notificationsRouter.patch('/:id/read', async (c) => {
  const { userId } = c.get('user');
  const notificationId = c.req.param('id');
  const db = c.get('db');

  const rows = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)))
    .returning({ id: notifications.id });

  if (rows.length === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Notification not found', status: 404 } },
      404,
    );
  }

  return c.body(null, 204);
});

// DELETE /v1/notifications/:id — delete a single notification
notificationsRouter.delete('/:id', async (c) => {
  const { userId } = c.get('user');
  const notificationId = c.req.param('id');
  const db = c.get('db');

  const rows = await db
    .delete(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)))
    .returning({ id: notifications.id });

  if (rows.length === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Notification not found', status: 404 } },
      404,
    );
  }

  return c.body(null, 204);
});
