import type { Redis } from 'ioredis';
import type { MiddlewareHandler } from 'hono';

import { getClientIp } from '../lib/clientIp.js';
import { ErrorCode } from './errorHandler.js';

const LIMIT = 60;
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

export function createRateLimiter(redis: Redis): MiddlewareHandler {
  return async (c, next) => {
    // Derive the key: userId for authenticated requests, client IP otherwise
    const user = c.get('user') as { userId: string } | undefined;
    let key: string;
    if (user?.userId) {
      key = user.userId;
    }
    else {
      key = getClientIp(c);
    }

    const redisKey = `ratelimit:${key}`;
    const allowed = await checkRedisRateLimit(redis, redisKey, LIMIT, WINDOW_SECONDS);

    if (!allowed) {
      c.header('Retry-After', '60');
      return c.json(
        { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests', status: 429 } },
        429,
      );
    }

    return await next();
  };
}
