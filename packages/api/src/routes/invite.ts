import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { getRedis } from '@calcloak/shared/redis';

import type { getDb } from '@calcloak/shared/db';
import { inviteCodes, users } from '@calcloak/shared/schema';

import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { auditEvent, AuditEventType } from '../lib/audit.js';
import { checkRedisRateLimit } from '../middleware/rateLimit.js';
import { requireRedisUrl } from '../lib/redis.js';
import { logger } from '../lib/logger.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const inviteRouter = new Hono<{ Variables: AppVariables }>();

// POST /v1/invite/redeem
// Requires authentication but NOT requireActive (this IS the activation endpoint).
// Rate-limited per userId: 5 attempts per 900s.
// Invite codes are case-insensitive — normalize to uppercase before lookup.
inviteRouter.post('/redeem', authMiddleware, async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');
  const redis = getRedis(requireRedisUrl());

  // Per-userId rate limit on invite-code attempts (prevents code enumeration)
  const rateKey = `ml:rl:invite:${userId}`;
  const allowed = await checkRedisRateLimit(redis, rateKey, 5, 900);
  if (!allowed) {
    return c.json(
      {
        error: {
          code: ErrorCode.RATE_LIMITED,
          message: 'Too many attempts. Try again later.',
          status: 429,
        },
      },
      429,
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  }
  catch {
    return c.json(
      {
        error: {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Invalid JSON body',
          status: 400,
        },
      },
      400,
    );
  }

  if (typeof body !== 'object' || body === null) {
    return c.json(
      {
        error: {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Request body must be an object',
          status: 400,
        },
      },
      400,
    );
  }

  const { code } = body as Record<string, unknown>;

  if (typeof code !== 'string' || code.trim().length === 0) {
    return c.json(
      {
        error: {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'code is required',
          status: 400,
        },
      },
      400,
    );
  }

  // Normalize to uppercase — invite codes are case-insensitive
  const normalizedCode = code.trim().toUpperCase();

  // Check current user status: if already active, return idempotent success
  const userRows = await db
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId));

  const currentUser = userRows[0];
  if (!currentUser) {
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

  if (currentUser.status === 'active') {
    // Already active — idempotent, does not consume invite uses
    return c.json({ message: 'Already active' }, 200);
  }

  // Pre-check without lock: fast rejection for obvious invalids
  const preCheckNow = new Date().toISOString();
  const preCheckRows = await db
    .select({ id: inviteCodes.id, currentUses: inviteCodes.currentUses, maxUses: inviteCodes.maxUses, expiresAt: inviteCodes.expiresAt })
    .from(inviteCodes)
    .where(eq(inviteCodes.code, normalizedCode));

  const preCheck = preCheckRows[0];

  if (!preCheck || (preCheck.expiresAt !== null && preCheck.expiresAt < preCheckNow) || preCheck.currentUses >= preCheck.maxUses) {
    // Merge all invalid reasons into one generic response (prevents code probing)
    logger.debug({ userId }, 'invite/redeem: pre-check failed');
    return c.json(
      {
        error: {
          code: ErrorCode.INVALID_INVITE_CODE,
          message: 'That invite code is invalid.',
          status: 422,
        },
      },
      422,
    );
  }

  // Transactional lock-and-redeem: FOR UPDATE prevents concurrent over-consumption
  try {
    const redeemed = await db.transaction(async (tx) => {
      // Snapshot `now` inside the transaction so expiry re-validation uses lock-time wall clock
      const now = new Date().toISOString();

      // SELECT FOR UPDATE — serializes concurrent redeems for the same code
      const lockedRows = await tx
        .select({ id: inviteCodes.id, currentUses: inviteCodes.currentUses, maxUses: inviteCodes.maxUses, expiresAt: inviteCodes.expiresAt })
        .from(inviteCodes)
        .where(eq(inviteCodes.code, normalizedCode))
        .for('update');

      const locked = lockedRows[0];

      // Re-validate under lock
      if (!locked || (locked.expiresAt !== null && locked.expiresAt < now) || locked.currentUses >= locked.maxUses) {
        return false;
      }

      // Atomically increment uses and activate the user
      await tx
        .update(inviteCodes)
        .set({ currentUses: sql`${inviteCodes.currentUses} + 1` })
        .where(eq(inviteCodes.id, locked.id));

      await tx
        .update(users)
        .set({ status: 'active', updatedAt: now })
        .where(and(eq(users.id, userId), eq(users.status, 'pending_invite')));

      return true;
    });

    if (!redeemed) {
      return c.json(
        {
          error: {
            code: ErrorCode.INVALID_INVITE_CODE,
            message: 'That invite code is invalid.',
            status: 422,
          },
        },
        422,
      );
    }
  }
  catch (err) {
    logger.error({ err, userId }, 'invite/redeem: transaction failed');
    throw err;
  }

  // Clear the rate-limit counter on success so the user can try again if needed
  await redis.del(rateKey);

  void auditEvent(c, { userId, eventType: AuditEventType.INVITE_REDEEMED }, db);

  return c.json({ message: 'Account activated' }, 200);
});
