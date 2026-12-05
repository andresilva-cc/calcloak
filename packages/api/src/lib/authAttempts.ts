import type { Redis } from 'ioredis';

const ATTEMPTS_TTL_SECONDS = 3600;

// Backoff schedule:
// Attempts 1–5:  no lockout
// Attempts 6–10: 30-second lockout per attempt
// Attempts 11–20: 5-minute lockout per attempt
// Attempts 21+:  1-hour lockout per attempt
function computeLockoutMs(count: number): number {
  if (count <= 5) {
    return 0;
  }
  if (count <= 10) {
    return 30 * 1000;
  }
  if (count <= 20) {
    return 5 * 60 * 1000;
  }
  return 60 * 60 * 1000;
}

// Lua script: atomically GET, increment count, compute lockedUntil, SET with TTL
// KEYS[1] = auth-attempts:<email>
// ARGV[1] = current timestamp (ms, as string)
// ARGV[2] = TTL in seconds
// Returns: JSON string of the updated { count, lockedUntil }
const LUA_RECORD_ATTEMPT = `
local raw = redis.call('get', KEYS[1])
local count = 0
if raw then
  local parsed = cjson.decode(raw)
  count = parsed['count']
end
count = count + 1
local lockedUntil = cjson.null
local lockoutMs = 0
if count > 20 then
  lockoutMs = 3600000
elseif count > 10 then
  lockoutMs = 300000
elseif count > 5 then
  lockoutMs = 30000
end
if lockoutMs > 0 then
  lockedUntil = tonumber(ARGV[1]) + lockoutMs
end
local result = cjson.encode({ count = count, lockedUntil = lockedUntil })
redis.call('set', KEYS[1], result, 'EX', tonumber(ARGV[2]))
return result
`;

interface AttemptState {
  count: number;
  lockedUntil: number | null;
}

export interface BlockedResult {
  blocked: boolean;
  retryAfterMs: number;
}

/**
 * Read-only check: returns whether the email is currently locked out.
 * Called at the top of each protected route before any DB work.
 */
export async function isBlocked(redis: Redis, email: string): Promise<BlockedResult> {
  const key = `auth-attempts:${email.toLowerCase()}`;
  const raw = await redis.get(key);
  if (!raw) {
    return { blocked: false, retryAfterMs: 0 };
  }

  const state = JSON.parse(raw) as AttemptState;
  if (state.lockedUntil !== null && Date.now() < state.lockedUntil) {
    return { blocked: true, retryAfterMs: state.lockedUntil - Date.now() };
  }

  return { blocked: false, retryAfterMs: 0 };
}

/**
 * Atomically increment the failed-attempt counter and apply the appropriate lockout.
 * Called only after a confirmed credential failure.
 */
export async function recordFailedAttempt(redis: Redis, email: string): Promise<BlockedResult> {
  const key = `auth-attempts:${email.toLowerCase()}`;
  const now = Date.now();

  const raw = await redis.eval(
    LUA_RECORD_ATTEMPT,
    1,
    key,
    String(now),
    String(ATTEMPTS_TTL_SECONDS),
  ) as string;

  if (!raw) {
    return { blocked: false, retryAfterMs: 0 };
  }

  const state = JSON.parse(raw) as AttemptState;
  const lockoutMs = computeLockoutMs(state.count);
  if (lockoutMs > 0 && state.lockedUntil !== null && Date.now() < state.lockedUntil) {
    return { blocked: true, retryAfterMs: state.lockedUntil - Date.now() };
  }

  return { blocked: false, retryAfterMs: 0 };
}

/**
 * Delete the failed-attempt record for this email (call on successful login).
 */
export async function clearAttempts(redis: Redis, email: string): Promise<void> {
  const key = `auth-attempts:${email.toLowerCase()}`;
  await redis.del(key);
}
