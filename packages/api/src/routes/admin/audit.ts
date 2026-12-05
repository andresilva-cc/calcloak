import { and, desc, eq, lt } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { auditEvents } from '@calcloak/shared/schema';

import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const adminAuditRouter = new Hono<{ Variables: AppVariables }>();

adminAuditRouter.use('*', authMiddleware);
adminAuditRouter.use('*', requireAdmin);

const PAGE_LIMIT = 100;

// GET /v1/admin/audit?userId=&before=&limit=
adminAuditRouter.get('/', async (c) => {
  const userIdParam = c.req.query('userId');
  if (!userIdParam) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'userId query parameter is required', status: 400 } },
      400,
    );
  }

  const beforeParam = c.req.query('before');
  const limitParam = c.req.query('limit');

  const limit = Math.min(
    limitParam ? (parseInt(limitParam, 10) || PAGE_LIMIT) : PAGE_LIMIT,
    PAGE_LIMIT,
  );

  const db = c.get('db');

  const conditions = [eq(auditEvents.userId, userIdParam)];
  if (beforeParam) {
    const beforeDate = new Date(beforeParam);
    if (!isNaN(beforeDate.getTime())) {
      conditions.push(lt(auditEvents.occurredAt, beforeDate));
    }
  }

  const rows = await db
    .select({
      id: auditEvents.id,
      userId: auditEvents.userId,
      eventType: auditEvents.eventType,
      occurredAt: auditEvents.occurredAt,
      ip: auditEvents.ip,
      userAgent: auditEvents.userAgent,
      externalSystem: auditEvents.externalSystem,
      metadata: auditEvents.metadata,
    })
    .from(auditEvents)
    .where(and(...conditions))
    .orderBy(desc(auditEvents.occurredAt))
    .limit(limit);

  return c.json({ events: rows, count: rows.length });
});
