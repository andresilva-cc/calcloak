import type { Redis } from 'ioredis';

import { createSharedLogger } from './logger-redact.js';

const logger = createSharedLogger();

// ─── Key scheme ───────────────────────────────────────────────────────────────
//
// Key: webhook-arrivals:{provider}:{bucket}
//   where bucket = Math.floor(Date.now() / 60_000)  (one bucket per minute)
//
// Each accepted webhook INCRs the current-minute bucket.
// TTL = window + slack (2 extra minutes) so stale buckets are reaped automatically.
// Summing the last N buckets gives arrivals over N minutes.

const KEY_PREFIX = 'webhook-arrivals';

function currentBucket(): number {
  return Math.floor(Date.now() / 60_000);
}

function bucketKey(provider: string, bucket: number): string {
  return `${KEY_PREFIX}:${provider}:${bucket}`;
}

// Lua: INCR then EXPIRE only on first write (keeps both atomic).
// KEYS[1] = bucket key, ARGV[1] = TTL in seconds
const LUA_INCR_EXPIRE = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;

/**
 * Increments the arrival counter for the current minute bucket.
 * Fails open — a Redis error must never break webhook processing.
 */
export async function incrementWebhookArrival(redis: Redis, provider: string): Promise<void> {
  const bucket = currentBucket();
  const key = bucketKey(provider, bucket);
  // TTL = windowMinutes (max we ever query) + 2-minute slack
  const ttlSeconds = (WEBHOOK_ARRIVAL_WINDOW_MINUTES + 2) * 60;
  try {
    await redis.eval(LUA_INCR_EXPIRE, 1, key, String(ttlSeconds));
  }
  catch (err) {
    // Metric increment must never break webhook processing — fail open.
    logger.debug({ err }, 'webhook_arrival_increment_failed');
  }
}

/**
 * Sums arrivals across the last `windowMinutes` minute buckets (inclusive of current).
 */
export async function sumWebhookArrivals(redis: Redis, provider: string, windowMinutes: number): Promise<number> {
  const now = currentBucket();
  const keys: string[] = [];
  for (let i = 0; i < windowMinutes; i++) {
    keys.push(bucketKey(provider, now - i));
  }
  if (keys.length === 0) return 0;
  const values = await redis.mget(...keys);
  return values.reduce<number>((sum, v) => sum + (v === null ? 0 : Number(v)), 0);
}

// Bucket retention window: how long each per-minute counter is kept in Redis.
// Must be >= the alert window so buckets are still present when the checker queries.
// Defaults to 1440 min (24 h) to match the default alert window in webhook-zero-delivery.ts.
// Override via env to match a custom alert window.
export const WEBHOOK_ARRIVAL_WINDOW_MINUTES
  = process.env['WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES'] !== undefined
    ? Number(process.env['WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES'])
    : 1440;
