import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { accounts, calendars } from '@calcloak/shared/schema';
import type { CalendarResponse, CalendarsResponse } from '@calcloak/shared/types';

import { authMiddleware } from '../middleware/auth.js';
import { requireActive } from '../middleware/requireActive.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const calendarsRouter = new Hono<{ Variables: AppVariables }>();

// All /calendars routes require authentication + active account
calendarsRouter.use('*', authMiddleware);
calendarsRouter.use('*', requireActive);

// GET /v1/calendars — requires auth
// Returns calendars from all healthy (non-needs_reauth, non-deleted) accounts plus a
// reauthAccounts list for any accounts that need reconnection (M.20 graceful degradation).
calendarsRouter.get('/', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rows = await db
    .select({
      id: calendars.id,
      accountId: calendars.accountId,
      externalId: calendars.externalId,
      name: calendars.name,
      accessRole: calendars.accessRole,
      isWritable: calendars.isWritable,
      calendarKind: calendars.calendarKind,
      provider: accounts.provider,
      accountEmail: accounts.email,
      accountStatus: accounts.status,
    })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(accounts.userId, userId), isNull(accounts.deletedAt)));

  // Collect unique accounts needing reauth (deduplicated by accountId).
  const reauthAccountIds = new Map<string, { id: string; provider: string }>();
  for (const r of rows) {
    if (r.accountStatus === 'needs_reauth' && !reauthAccountIds.has(r.accountId)) {
      reauthAccountIds.set(r.accountId, { id: r.accountId, provider: r.provider });
    }
  }

  // Return only calendars from healthy accounts.
  const calendarsPayload: CalendarResponse[] = rows
    .filter(r => r.accountStatus !== 'needs_reauth')
    .map(r => ({
      id: r.id,
      accountId: r.accountId,
      externalId: r.externalId,
      name: r.name,
      accessRole: r.accessRole,
      isWritable: r.isWritable ?? null,
      calendarKind: r.calendarKind ?? null,
      provider: r.provider,
      accountEmail: r.accountEmail,
    }));

  const response: CalendarsResponse = {
    calendars: calendarsPayload,
    reauthAccounts: [...reauthAccountIds.values()],
  };
  return c.json(response);
});
