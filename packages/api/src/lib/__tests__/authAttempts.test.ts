import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';

// ── In-memory Redis simulator for real-counter progression tests ──────────────
// Implements the LUA_RECORD_ATTEMPT Lua script in JS.
// Backoff schedule (mirrors authAttempts.ts):
//   count <= 5:  no lockout
//   count <= 10: 30 s
//   count <= 20: 5 min
//   count 21+:   60 min

type EvalArgs = [script: string, numkeys: number, ...rest: string[]];

function makeMemoryRedis(): Redis {
  const store = new Map<string, string>();

  const evalRecordAttempt = (key: string, nowMs: number, ttlSec: number): string => {
    const raw = store.get(key) ?? null;
    let count = 0;
    if (raw) {
      const parsed = JSON.parse(raw) as { count: number; lockedUntil: number | null };
      count = parsed.count;
    }
    count += 1;

    let lockoutMs = 0;
    if (count > 20) lockoutMs = 3_600_000;
    else if (count > 10) lockoutMs = 300_000;
    else if (count > 5) lockoutMs = 30_000;

    const lockedUntil = lockoutMs > 0 ? nowMs + lockoutMs : null;
    const result = JSON.stringify({ count, lockedUntil });
    store.set(key, result);
    void ttlSec;
    return result;
  };

  return {
    get: (key: string): Promise<string | null> => Promise.resolve(store.get(key) ?? null),

    set: (key: string, value: string, ..._args: unknown[]): Promise<'OK'> => {
      store.set(key, value);
      return Promise.resolve('OK' as const);
    },

    del: (...keys: string[]): Promise<number> => {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count++;
      }
      return Promise.resolve(count);
    },

    eval: (...args: EvalArgs): Promise<string | null> => {
      const [script, , rawKey, nowStr, ttlStr] = args;
      const key = rawKey ?? '';
      if (script.includes('cjson.decode')) {
        return Promise.resolve(evalRecordAttempt(key, Number(nowStr ?? '0'), Number(ttlStr ?? '3600')));
      }
      return Promise.resolve(null);
    },
  } as unknown as Redis;
}

// ─────────────────────────────────────────────────────────────────────────────

function makeMockRedis(): {
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
} & Partial<Redis> {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(null),
  };
}

describe('isBlocked', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns { blocked: false, retryAfterMs: 0 } when no record exists for the email', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    redis.get.mockResolvedValue(null);

    const result = await isBlocked(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(false);
    expect(result.retryAfterMs).toBe(0);
  });

  it('returns { blocked: false, retryAfterMs: 0 } when count is below the threshold (5)', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    redis.get.mockResolvedValue(JSON.stringify({ count: 4, lockedUntil: null }));

    const result = await isBlocked(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(false);
    expect(result.retryAfterMs).toBe(0);
  });

  it('returns { blocked: false, retryAfterMs: 0 } when lockedUntil is in the past', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    const pastTime = Date.now() - 10000;
    redis.get.mockResolvedValue(JSON.stringify({ count: 6, lockedUntil: pastTime }));

    const result = await isBlocked(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(false);
  });

  it('returns { blocked: true, retryAfterMs > 0 } when lockedUntil is in the future', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    const futureTime = Date.now() + 30000;
    redis.get.mockResolvedValue(JSON.stringify({ count: 6, lockedUntil: futureTime }));

    const result = await isBlocked(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(true);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(result.retryAfterMs).toBeLessThanOrEqual(30000);
  });

  it('uses lowercase email as the Redis key', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    redis.get.mockResolvedValue(null);

    await isBlocked(redis as unknown as Redis, 'User@EXAMPLE.COM');
    const calls = redis.get.mock.calls as unknown as string[][];
    expect(calls[0]?.[0]).toBe('auth-attempts:user@example.com');
  });
});

describe('recordFailedAttempt', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('increments count atomically via eval', async () => {
    const { recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    // eval returns the new state after recording: count=1, lockedUntil=null
    redis.eval.mockResolvedValue(JSON.stringify({ count: 1, lockedUntil: null }));

    await recordFailedAttempt(redis as unknown as Redis, 'user@example.com');
    expect(redis.eval).toHaveBeenCalledOnce();
  });

  it('passes the auth-attempts:<email> key (lowercased) to eval', async () => {
    const { recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    redis.eval.mockResolvedValue(JSON.stringify({ count: 1, lockedUntil: null }));

    await recordFailedAttempt(redis as unknown as Redis, 'User@EXAMPLE.COM');
    const calls = redis.eval.mock.calls as unknown as unknown[][];
    // The key argument (index 2 after script and numkeys) should be lowercase
    const keyArg = calls[0]?.[2];
    expect(keyArg).toBe('auth-attempts:user@example.com');
  });

  it('returns { blocked: false, retryAfterMs: 0 } on first 5 attempts (no lockout)', async () => {
    const { recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    redis.eval.mockResolvedValue(JSON.stringify({ count: 5, lockedUntil: null }));

    const result = await recordFailedAttempt(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(false);
    expect(result.retryAfterMs).toBe(0);
  });

  it('returns { blocked: true, retryAfterMs > 0 } on attempt 6 (30-second lockout)', async () => {
    const { recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMockRedis();
    const lockedUntil = Date.now() + 30000;
    redis.eval.mockResolvedValue(JSON.stringify({ count: 6, lockedUntil }));

    const result = await recordFailedAttempt(redis as unknown as Redis, 'user@example.com');
    expect(result.blocked).toBe(true);
    expect(result.retryAfterMs).toBeGreaterThan(0);
  });
});

describe('clearAttempts', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls DEL with auth-attempts:<email> key', async () => {
    const { clearAttempts } = await import('../authAttempts.js');
    const redis = makeMockRedis();

    await clearAttempts(redis as unknown as Redis, 'user@example.com');
    const calls = redis.del.mock.calls as unknown as string[][];
    expect(calls[0]?.[0]).toBe('auth-attempts:user@example.com');
  });

  it('uses lowercase email', async () => {
    const { clearAttempts } = await import('../authAttempts.js');
    const redis = makeMockRedis();

    await clearAttempts(redis as unknown as Redis, 'USER@EXAMPLE.COM');
    const calls = redis.del.mock.calls as unknown as string[][];
    expect(calls[0]?.[0]).toBe('auth-attempts:user@example.com');
  });
});

describe('/verify OTP lockout — real counter progression', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is NOT blocked after 0 failed attempts', async () => {
    const { isBlocked } = await import('../authAttempts.js');
    const redis = makeMemoryRedis();

    const result = await isBlocked(redis, 'attacker@example.com');
    expect(result.blocked).toBe(false);
  });

  it('is NOT blocked after exactly 5 failed attempts (threshold is > 5)', async () => {
    const { isBlocked, recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMemoryRedis();
    const email = 'attacker5@example.com';

    for (let i = 0; i < 5; i++) {
      await recordFailedAttempt(redis, email);
    }

    const result = await isBlocked(redis, email);
    expect(result.blocked).toBe(false);
  });

  it('becomes blocked after 6 failed attempts (30-second lockout)', async () => {
    const { isBlocked, recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMemoryRedis();
    const email = 'attacker6@example.com';

    let lastResult = { blocked: false, retryAfterMs: 0 };
    for (let i = 0; i < 6; i++) {
      lastResult = await recordFailedAttempt(redis, email);
    }

    expect(lastResult.blocked).toBe(true);
    expect(lastResult.retryAfterMs).toBeGreaterThan(0);
    expect(lastResult.retryAfterMs).toBeLessThanOrEqual(30_000);

    const check = await isBlocked(redis, email);
    expect(check.blocked).toBe(true);
  });

  it('remains blocked on subsequent checks while lockedUntil is in the future', async () => {
    const { isBlocked, recordFailedAttempt } = await import('../authAttempts.js');
    const redis = makeMemoryRedis();
    const email = 'attacker-persist@example.com';

    for (let i = 0; i < 6; i++) {
      await recordFailedAttempt(redis, email);
    }

    const [c1, c2, c3] = await Promise.all([
      isBlocked(redis, email),
      isBlocked(redis, email),
      isBlocked(redis, email),
    ]);
    expect(c1.blocked).toBe(true);
    expect(c2.blocked).toBe(true);
    expect(c3.blocked).toBe(true);
  });

  it('clearAttempts removes the lockout — isBlocked returns false after clear', async () => {
    const { isBlocked, recordFailedAttempt, clearAttempts } = await import('../authAttempts.js');
    const redis = makeMemoryRedis();
    const email = 'success@example.com';

    for (let i = 0; i < 6; i++) {
      await recordFailedAttempt(redis, email);
    }
    expect((await isBlocked(redis, email)).blocked).toBe(true);

    await clearAttempts(redis, email);

    const result = await isBlocked(redis, email);
    expect(result.blocked).toBe(false);
    expect(result.retryAfterMs).toBe(0);
  });
});
