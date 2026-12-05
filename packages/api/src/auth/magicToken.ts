import { createHash, randomBytes, randomInt } from 'node:crypto';

import type { Redis } from 'ioredis';

const MAGIC_LINK_TTL_SECONDS = 900; // 15 minutes

export interface PendingMagicLink {
  email: string;
  nonce: string;
  otp: string;
  createdAt: number;
}

// Lua: atomic OTP consume (single-use, eliminates race + crash-leaves-stale-key edge).
// KEYS[1] = secondary OTP key (ml:otp:<email>:<otp>)
// Returns:
//   the JSON record string — primary found, both keys deleted
//   ""                     — secondary not found
//   "__primary_missing__"  — secondary existed but primary was already consumed; secondary cleaned
const LUA_CONSUME_OTP = `
local hash = redis.call('GET', KEYS[1])
if not hash then return "" end
local primary = "ml:token:" .. hash
local val = redis.call('GET', primary)
if not val then
  redis.call('DEL', KEYS[1])
  return "__primary_missing__"
end
redis.call('DEL', primary)
redis.call('DEL', KEYS[1])
return val
`;

// Lua: nonce-aware atomic consume (used by token/link path).
// KEYS[1]  = token key (ml:token:<hash>)
// ARGV[1]  = expected nonce supplied by the caller
// Returns:
//   the JSON record string  — nonce matched, key deleted (single-use)
//   ""                      — key not found or already consumed
//   "__nonce_mismatch__"    — key exists but nonce does NOT match; key is NOT deleted
const LUA_GET_DEL_NONCE = `
local val = redis.call('GET', KEYS[1])
if not val then return "" end
local ok, parsed = pcall(cjson.decode, val)
if not ok then return "" end
if parsed["nonce"] ~= ARGV[1] then return "__nonce_mismatch__" end
redis.call('DEL', KEYS[1])
return val
`;

export const NONCE_MISMATCH_SENTINEL = '__nonce_mismatch__';

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function tokenKey(hash: string): string {
  return `ml:token:${hash}`;
}

function otpKey(email: string, otp: string): string {
  return `ml:otp:${email.toLowerCase()}:${otp}`;
}

/**
 * Generate a magic-link token, OTP, and browser nonce. Store in Redis.
 * Only the sha256 hash of the raw token is used as the Redis key.
 * Returns rawToken and nonce (for the ml_nonce cookie) and otp (for the email).
 */
export async function createMagicToken(
  redis: Redis,
  email: string,
): Promise<{ rawToken: string; nonce: string; otp: string }> {
  const rawToken = randomBytes(32).toString('base64url');
  const nonce = randomBytes(16).toString('hex');
  // 6-digit OTP: cryptographically uniform via randomInt
  const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');

  const hash = sha256Hex(rawToken);
  const record: PendingMagicLink = {
    email,
    nonce,
    otp,
    createdAt: Date.now(),
  };

  const primaryKey = tokenKey(hash);
  const secondaryKey = otpKey(email, otp);

  await redis.multi()
    .set(primaryKey, JSON.stringify(record), 'EX', MAGIC_LINK_TTL_SECONDS)
    .set(secondaryKey, hash, 'EX', MAGIC_LINK_TTL_SECONDS)
    .exec();

  return { rawToken, nonce, otp };
}

/**
 * Atomically consume a magic-link token with nonce verification.
 *
 * The Lua script GETs the record, compares the stored nonce to `requestNonce`,
 * and only DELs + returns the record when they match. On a nonce mismatch the
 * key is left intact so the user can retry (e.g. from the correct browser or via
 * the OTP path). Returns null for all failure cases (not found, already consumed,
 * nonce mismatch) so the caller sees a uniform 400 with no info leak.
 */
export async function consumeMagicToken(
  redis: Redis,
  rawToken: string,
  requestNonce: string,
): Promise<PendingMagicLink | null> {
  const hash = sha256Hex(rawToken);
  const key = tokenKey(hash);

  const raw = await redis.eval(LUA_GET_DEL_NONCE, 1, key, requestNonce) as string | null;
  if (!raw || raw === NONCE_MISMATCH_SENTINEL) {
    return null;
  }

  return JSON.parse(raw) as PendingMagicLink;
}

export const OTP_PRIMARY_MISSING_SENTINEL = '__primary_missing__';

/**
 * Atomically consume a magic-link via the OTP secondary index using a single Lua
 * script. The script looks up the primary hash from the secondary OTP key, GETs
 * and DELs the primary, DELs the secondary — all in one round-trip, eliminating:
 *   • the race window between the separate GET and GET+DEL calls
 *   • the crash-leaves-stale-key edge (secondary is cleaned up in the same script)
 *
 * Returns the PendingMagicLink record, or null if not found / OTP mismatch.
 */
export async function consumeMagicOtp(
  redis: Redis,
  email: string,
  otp: string,
): Promise<PendingMagicLink | null> {
  const secondary = otpKey(email, otp);
  const raw = await redis.eval(LUA_CONSUME_OTP, 1, secondary) as string | null;

  if (!raw || raw === '' || raw === OTP_PRIMARY_MISSING_SENTINEL) {
    return null;
  }

  const record = JSON.parse(raw) as PendingMagicLink;
  // Confirm the record actually matches the requested email (case-insensitive)
  if (record.email.toLowerCase() !== email.toLowerCase()) {
    return null;
  }

  return record;
}
