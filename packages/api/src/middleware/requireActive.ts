import type { MiddlewareHandler } from 'hono';
import { eq } from 'drizzle-orm';

import type { getDb } from '@calcloak/shared/db';
import { users } from '@calcloak/shared/schema';
import { ErrorCode } from './errorHandler.js';

type Db = ReturnType<typeof getDb>;

/**
 * Requires that the authenticated user's status is 'active'.
 * Must run AFTER authMiddleware (which sets c.get('user')).
 *
 * Fail-closed: if the user row is missing (e.g. race), returns 401 not 500.
 * Apply to all feature routers. Whitelisted paths must NOT use this middleware:
 *   GET  /v1/users/me          — user must see their own status
 *   POST /v1/invite/redeem     — the activation endpoint itself
 *   POST /v1/auth/*            — public auth endpoints
 *   GET  /health               — health check
 *   /v1/admin/*                — admin routes
 */
export const requireActive: MiddlewareHandler = async (c, next) => {
  const userCtx = c.get('user') as { userId: string; role: string } | undefined;

  // authMiddleware should have rejected before we get here; fail closed
  if (!userCtx) {
    return c.json(
      {
        error: {
          code: ErrorCode.UNAUTHORIZED,
          message: 'Not authenticated',
          status: 401,
        },
      },
      401,
    );
  }

  const db = c.get('db') as Db;

  const rows = await db
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userCtx.userId));

  const user = rows[0];

  if (!user) {
    // Row missing — fail closed (could be a race after account deletion)
    return c.json(
      {
        error: {
          code: ErrorCode.UNAUTHORIZED,
          message: 'User not found',
          status: 401,
        },
      },
      401,
    );
  }

  if (user.status !== 'active') {
    return c.json(
      {
        error: {
          code: ErrorCode.INVITE_REQUIRED,
          message: 'Account not activated. Redeem an invite code to continue.',
          status: 403,
        },
      },
      403,
    );
  }

  await next();
};
