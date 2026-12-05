import type { Redis } from 'ioredis';

import { checkRedisRateLimit } from '../middleware/rateLimit.js';

/**
 * Per-IP rate limit for POST /auth/magic-link: 5 requests per 600s.
 * Returns true if the request is within limit.
 */
export async function checkMagicLinkIpLimit(redis: Redis, ip: string): Promise<boolean> {
  const key = `ml:rl:ip:${ip}`;
  return checkRedisRateLimit(redis, key, 5, 600);
}

/**
 * Per-email rate limit for POST /auth/magic-link: 3 requests per 600s.
 * Returns true if the request is within limit.
 */
export async function checkMagicLinkEmailLimit(redis: Redis, email: string): Promise<boolean> {
  const key = `ml:rl:email:${email.toLowerCase()}`;
  return checkRedisRateLimit(redis, key, 3, 600);
}

/**
 * Per-IP request-rate cap for POST /auth/verify: 5 requests per 600s.
 * Uses the INCR-based LUA_RATE_LIMIT (same as all other request-rate caps).
 * Key prefix ml:rl:verify:rq: is DISTINCT from the OTP brute-force key so the
 * two counters never share a Redis key and cannot corrupt each other's format.
 * Returns true if the request is within limit.
 */
export async function checkVerifyIpLimit(redis: Redis, ip: string): Promise<boolean> {
  const key = `ml:rl:verify:rq:${ip}`;
  return checkRedisRateLimit(redis, key, 5, 600);
}
