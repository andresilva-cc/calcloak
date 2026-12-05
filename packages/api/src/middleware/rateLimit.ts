import type { Redis } from 'ioredis';
import type { Context, MiddlewareHandler } from 'hono';

import { verifyAccessToken } from '../auth/jwt.js';
import { getClientIp } from '../lib/clientIp.js';
import { ErrorCode } from './errorHandler.js';

export const USER_LIMIT = 300;
export const IP_LIMIT = 60;
export const AUTH_IP_LIMIT = 60;
const WINDOW_SECONDS = 60;

// Lua script: atomically INCR and set TTL only on the first request in the window.
// If the process crashes after INCR but before EXPIRE the TTL is never set;
// this script keeps both operations in a single atomic call to prevent that.
// KEYS[1] = rate-limit key
// ARGV[1] = window in seconds
// Returns: new count (integer)
const LUA_RATE_LIMIT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;

/**
 * Runs LUA_RATE_LIMIT atomically against `key`.
 * Returns true if the request is within the limit, false if it should be rejected.
 */
export async function checkRedisRateLimit(
  redis: Redis,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const count = await redis.eval(LUA_RATE_LIMIT, 1, key, String(windowSeconds)) as number;
  return count <= limit;
}

async function bearerUserId(c: Context): Promise<string | null> {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return null;
  }
  try {
    return (await verifyAccessToken(header.slice(7))).userId;
  }
  catch {
    return null;
  }
}

async function resolveBucket(c: Context): Promise<{ key: string; limit: number }> {
  // Separate bucket so app traffic can't starve sign-in/refresh; magic-link and verify keep their own stricter limits.
  if (c.req.path.startsWith('/v1/auth/')) {
    return { key: `ratelimit:auth:${getClientIp(c)}`, limit: AUTH_IP_LIMIT };
  }
  // Global limiter runs before route auth, so `user` is usually unset and the bearer is verified here.
  const contextUser = c.get('user') as { userId: string } | undefined;
  const userId = contextUser?.userId ?? await bearerUserId(c);
  if (userId) {
    return { key: `ratelimit:user:${userId}`, limit: USER_LIMIT };
  }
  return { key: `ratelimit:ip:${getClientIp(c)}`, limit: IP_LIMIT };
}

export function createRateLimiter(redis: Redis): MiddlewareHandler {
  return async (c, next) => {
    const { key, limit } = await resolveBucket(c);
    const allowed = await checkRedisRateLimit(redis, key, limit, WINDOW_SECONDS);

    if (!allowed) {
      c.header('Retry-After', String(WINDOW_SECONDS));
      return c.json(
        { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests', status: 429 } },
        429,
      );
    }

    return await next();
  };
}
