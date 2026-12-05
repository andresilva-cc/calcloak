import type { Redis } from 'ioredis';

import { logger } from '../lib/logger.js';

// ─── Key scheme ───────────────────────────────────────────────────────────────
//
// Rate cap:    webhook-user:{userId}:{minuteBucket}   (minuteBucket = floor(now/60000))
// Breaker:     webhook-user:{userId}:breaker          (INCR, TTL 300s reset on each over-cap)
// Paused flag: webhook-user:{userId}:paused           (SET EX backoffSeconds)
//
// Cap: if count > WEBHOOK_USER_CAP_PER_MIN in current minute → over cap.
// Breaker: INCR on each over-cap minute within the rolling TTL window;
//   at >= WEBHOOK_USER_BREAKER_CONSEC → trip (short gaps between over-cap minutes are tolerated).
// Trip: SET paused flag EX WEBHOOK_USER_BACKOFF_SECONDS; isUserPaused = EXISTS paused key.
//   On trip: DEL breaker counter so one over-cap minute after backoff does not re-trip.

// ─── Thresholds (env-configurable) ───────────────────────────────────────────

export const WEBHOOK_USER_CAP_PER_MIN = process.env['WEBHOOK_USER_CAP_PER_MIN'] !== undefined ? Number(process.env['WEBHOOK_USER_CAP_PER_MIN']) : 120;
export const WEBHOOK_USER_BREAKER_CONSEC = process.env['WEBHOOK_USER_BREAKER_CONSEC'] !== undefined ? Number(process.env['WEBHOOK_USER_BREAKER_CONSEC']) : 3;
export const WEBHOOK_USER_BACKOFF_SECONDS = process.env['WEBHOOK_USER_BACKOFF_SECONDS'] !== undefined ? Number(process.env['WEBHOOK_USER_BACKOFF_SECONDS']) : 300;

// ─── Lua: INCR + EXPIRE on first write ───────────────────────────────────────
// KEYS[1] = rate-cap key, ARGV[1] = TTL in seconds
// TTL = (window + 2) * 60  (1 minute window + 2-second slack)
const LUA_INCR_EXPIRE = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;

const RATE_CAP_TTL_SECONDS = (1 + 2) * 60; // 3 minutes
const BREAKER_TTL_SECONDS = 300;

function minuteBucket(): number {
  return Math.floor(Date.now() / 60_000);
}

function capKey(userId: string): string {
  return `webhook-user:${userId}:${minuteBucket().toString()}`;
}

function breakerKey(userId: string): string {
  return `webhook-user:${userId}:breaker`;
}

function pausedKey(userId: string): string {
  return `webhook-user:${userId}:paused`;
}

/**
 * Checks and counts a webhook event for the given user.
 *
 * Returns:
 *  - `allowed`: false when over cap or paused; true otherwise.
 *  - `tripped`: true ONLY on the first circuit-breaker trip (so caller alerts once).
 *
 * Fails open: Redis error → `{ allowed: true, tripped: false }`.
 */
export async function checkAndCountUserWebhook(
  redis: Redis,
  userId: string,
): Promise<{ allowed: boolean; tripped: boolean }> {
  try {
    // Check if user is currently paused
    const paused = await redis.exists(pausedKey(userId));
    if (paused > 0) {
      return { allowed: false, tripped: false };
    }

    // Increment current-minute counter
    const count = await redis.eval(LUA_INCR_EXPIRE, 1, capKey(userId), String(RATE_CAP_TTL_SECONDS)) as number;

    if (count <= WEBHOOK_USER_CAP_PER_MIN) {
      return { allowed: true, tripped: false };
    }

    // Over cap. The breaker counts over-cap minutes, so only the first over-cap webhook in a minute increments it.
    if (count > WEBHOOK_USER_CAP_PER_MIN + 1) {
      return { allowed: false, tripped: false };
    }
    const breakerCount = await redis.eval(LUA_INCR_EXPIRE, 1, breakerKey(userId), String(BREAKER_TTL_SECONDS)) as number;

    if (breakerCount >= WEBHOOK_USER_BREAKER_CONSEC) {
      // Trip: SET paused flag (NX so first setter wins, avoiding races)
      const tripResult = await redis.set(pausedKey(userId), '1', 'EX', WEBHOOK_USER_BACKOFF_SECONDS, 'NX');
      const firstTrip = tripResult === 'OK';

      if (firstTrip) {
        // Reset the breaker counter so a single over-cap minute after the pause
        // expires does not immediately re-trip the user.
        await redis.del(breakerKey(userId));
      }

      logger.warn({ userId, breakerCount }, 'webhook_user_breaker_tripped');
      return { allowed: false, tripped: firstTrip };
    }

    return { allowed: false, tripped: false };
  }
  catch (err) {
    // Fail open — dropping provider notifications is worse than a brief cap lapse; the reconciler covers gaps
    logger.debug({ err, userId }, 'webhook_user_cap_check_failed');
    return { allowed: true, tripped: false };
  }
}
