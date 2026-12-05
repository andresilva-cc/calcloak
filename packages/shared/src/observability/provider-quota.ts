import type { Redis } from 'ioredis';

import { createSharedLogger } from './logger-redact.js';

const logger = createSharedLogger();

// ─── Key scheme ───────────────────────────────────────────────────────────────
//
// Daily fixed bucket:  quota:{provider}:{YYYYMMDD}  (UTC date, 48h TTL)
// Tripped flag:        quota:{provider}:tripped:{YYYYMMDD}  (NX set, 48h TTL)
//
// TTL = 48h so rollover auto-clears even if the date ticks during a deploy.
// provider ∈ 'google' | 'microsoft'

export type QuotaProvider = 'google' | 'microsoft';

// ─── Thresholds (env-configurable) ───────────────────────────────────────────

export const PROVIDER_QUOTA_GOOGLE_DAILY = process.env['PROVIDER_QUOTA_GOOGLE_DAILY'] !== undefined ? Number(process.env['PROVIDER_QUOTA_GOOGLE_DAILY']) : 1_000_000;
export const PROVIDER_QUOTA_MICROSOFT_DAILY = process.env['PROVIDER_QUOTA_MICROSOFT_DAILY'] !== undefined ? Number(process.env['PROVIDER_QUOTA_MICROSOFT_DAILY']) : 1_000_000;
export const PROVIDER_QUOTA_TRIP_RATIO = process.env['PROVIDER_QUOTA_TRIP_RATIO'] !== undefined ? Number(process.env['PROVIDER_QUOTA_TRIP_RATIO']) : 0.8;

// TTL covers today + tomorrow so a bucket survives a date rollover mid-deploy.
const BUCKET_TTL_SECONDS = 172_800; // 48h

// ─── Key helpers ─────────────────────────────────────────────────────────────

function utcDateString(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

function quotaKey(provider: QuotaProvider): string {
  return `quota:${provider}:${utcDateString()}`;
}

function trippedKey(provider: QuotaProvider): string {
  return `quota:${provider}:tripped:${utcDateString()}`;
}

// ─── Lua: INCRBY then EXPIRE only on first write ──────────────────────────────
// KEYS[1] = bucket key, ARGV[1] = increment, ARGV[2] = TTL in seconds
const LUA_INCRBY_EXPIRE = `
local count = redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))
if count == tonumber(ARGV[1]) then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return count
`;

/**
 * Increments the daily quota counter for the given provider.
 * `by` is the estimated number of API calls made this cycle.
 * Fails open — a Redis error must never block sync.
 */
export async function incrementProviderQuota(redis: Redis, provider: QuotaProvider, by: number): Promise<void> {
  if (by <= 0) return;
  const key = quotaKey(provider);
  try {
    await redis.eval(LUA_INCRBY_EXPIRE, 1, key, String(by), String(BUCKET_TTL_SECONDS));
  }
  catch (err) {
    logger.debug({ err, provider }, 'provider_quota_increment_failed');
  }
}

/**
 * Returns the current daily quota count for the given provider (0 on miss or error).
 * Fails open.
 */
export async function getProviderQuotaCount(redis: Redis, provider: QuotaProvider): Promise<number> {
  const key = quotaKey(provider);
  try {
    const val = await redis.get(key);
    return val === null ? 0 : Number(val);
  }
  catch (err) {
    logger.debug({ err, provider }, 'provider_quota_get_failed');
    return 0;
  }
}

/**
 * Returns whether the daily quota count has crossed the trip threshold.
 */
export function isQuotaTripped(count: number, provider: QuotaProvider): boolean {
  const ceiling = provider === 'google' ? PROVIDER_QUOTA_GOOGLE_DAILY : PROVIDER_QUOTA_MICROSOFT_DAILY;
  return count >= Math.ceil(ceiling * PROVIDER_QUOTA_TRIP_RATIO);
}

/**
 * Attempts to set the tripped flag for the given provider (NX — set only if not exists).
 * Returns true ONLY on the first trip today so the caller alerts exactly once.
 * Fails open (returns false on Redis error to avoid duplicate alerts).
 */
export async function tryTripQuotaBreaker(redis: Redis, provider: QuotaProvider): Promise<boolean> {
  const key = trippedKey(provider);
  try {
    const result = await redis.set(key, '1', 'EX', BUCKET_TTL_SECONDS, 'NX');
    return result === 'OK';
  }
  catch (err) {
    logger.debug({ err, provider }, 'provider_quota_trip_failed');
    return false;
  }
}
