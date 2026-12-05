/**
 * Tests for the magic-link send-rate limiters (checkMagicLinkIpLimit /
 * checkMagicLinkEmailLimit) and the /verify per-IP request cap
 * (checkVerifyIpLimit).
 *
 * The send-rate limiter tests use a genuine in-memory Redis simulator that
 * runs the LUA_RATE_LIMIT INCR logic in JS, so the key prefix and per-limit
 * values are exercised — a wrong prefix or wrong threshold WILL fail these
 * tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';

// ── In-memory Redis simulator for INCR-based rate limiter ────────────────────
// Mirrors LUA_RATE_LIMIT in rateLimit.ts: INCR key, EXPIRE on first call.
// TTL expiry is not simulated (not needed for within-window tests).

type EvalArgs = [script: string, numkeys: number, key: string, windowStr: string];

function makeIncrRedis(): Redis {
  const store = new Map<string, number>();

  return {
    eval: (...args: EvalArgs): Promise<number> => {
      const [, , key] = args;
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return Promise.resolve(next);
    },
  } as unknown as Redis;
}

// ─────────────────────────────────────────────────────────────────────────────

describe('checkMagicLinkIpLimit — real counter, limit=5 per 600s', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns true for the first request (well under the 5-request limit)', async () => {
    const { checkMagicLinkIpLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();

    expect(await checkMagicLinkIpLimit(redis, '10.0.0.1')).toBe(true);
  });

  it('returns true for exactly 5 requests (at the limit)', async () => {
    const { checkMagicLinkIpLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();
    const ip = '10.0.0.2';

    let result = false;
    for (let i = 0; i < 5; i++) {
      result = await checkMagicLinkIpLimit(redis, ip);
    }
    expect(result).toBe(true);
  });

  it('returns false on the 6th request (exceeds limit=5)', async () => {
    const { checkMagicLinkIpLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();
    const ip = '10.0.0.3';

    for (let i = 0; i < 5; i++) {
      await checkMagicLinkIpLimit(redis, ip);
    }
    expect(await checkMagicLinkIpLimit(redis, ip)).toBe(false);
  });

  it('uses key prefix ml:rl:ip: with the literal IP', async () => {
    const { checkMagicLinkIpLimit } = await import('../magicLinkAttempts.js');
    let capturedKey = '';
    const redis = {
      eval: vi.fn().mockImplementation((_script: unknown, _n: unknown, key: string) => {
        capturedKey = key;
        return Promise.resolve(1);
      }),
    } as unknown as Redis;

    await checkMagicLinkIpLimit(redis, '1.2.3.4');
    expect(capturedKey).toBe('ml:rl:ip:1.2.3.4');
  });
});

describe('checkMagicLinkEmailLimit — real counter, limit=3 per 600s', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns true for the first request (well under the 3-request limit)', async () => {
    const { checkMagicLinkEmailLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();

    expect(await checkMagicLinkEmailLimit(redis, 'user@example.com')).toBe(true);
  });

  it('returns true for exactly 3 requests (at the limit)', async () => {
    const { checkMagicLinkEmailLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();
    const email = 'user2@example.com';

    let result = false;
    for (let i = 0; i < 3; i++) {
      result = await checkMagicLinkEmailLimit(redis, email);
    }
    expect(result).toBe(true);
  });

  it('returns false on the 4th request (exceeds limit=3)', async () => {
    const { checkMagicLinkEmailLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();
    const email = 'user3@example.com';

    for (let i = 0; i < 3; i++) {
      await checkMagicLinkEmailLimit(redis, email);
    }
    expect(await checkMagicLinkEmailLimit(redis, email)).toBe(false);
  });

  it('uses key prefix ml:rl:email: with the lowercased email', async () => {
    const { checkMagicLinkEmailLimit } = await import('../magicLinkAttempts.js');
    let capturedKey = '';
    const redis = {
      eval: vi.fn().mockImplementation((_script: unknown, _n: unknown, key: string) => {
        capturedKey = key;
        return Promise.resolve(1);
      }),
    } as unknown as Redis;

    await checkMagicLinkEmailLimit(redis, 'User@EXAMPLE.COM');
    expect(capturedKey).toBe('ml:rl:email:user@example.com');
  });

  it('IP and email counters are independent (different keys do not interfere)', async () => {
    const { checkMagicLinkIpLimit, checkMagicLinkEmailLimit } = await import('../magicLinkAttempts.js');
    const redis = makeIncrRedis();
    const ip = '10.0.0.9';
    const email = 'independent@example.com';

    // Exhaust email limit (3 requests)
    for (let i = 0; i < 3; i++) {
      await checkMagicLinkEmailLimit(redis, email);
    }
    // Email is now blocked
    expect(await checkMagicLinkEmailLimit(redis, email)).toBe(false);
    // But IP counter is untouched — first IP request should pass
    expect(await checkMagicLinkIpLimit(redis, ip)).toBe(true);
  });
});

describe('checkVerifyIpLimit — INCR-format, separate key from OTP counter', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses key prefix ml:rl:verify:rq: (distinct from auth-attempts: OTP key)', async () => {
    const { checkVerifyIpLimit } = await import('../magicLinkAttempts.js');

    let capturedKey = '';
    const redis = {
      eval: vi.fn().mockImplementation((_script: unknown, _n: unknown, key: string) => {
        capturedKey = key;
        return Promise.resolve(1);
      }),
    } as unknown as Redis;

    await checkVerifyIpLimit(redis, '1.2.3.4');
    expect(capturedKey).toBe('ml:rl:verify:rq:1.2.3.4');
    expect(capturedKey).not.toContain('auth-attempts');
  });

  it('returns true when count is within limit', async () => {
    const { checkVerifyIpLimit } = await import('../magicLinkAttempts.js');
    const redis = { eval: vi.fn().mockResolvedValue(3) } as unknown as Redis;

    expect(await checkVerifyIpLimit(redis, '1.2.3.4')).toBe(true);
  });

  it('returns false when count exceeds limit', async () => {
    const { checkVerifyIpLimit } = await import('../magicLinkAttempts.js');
    const redis = { eval: vi.fn().mockResolvedValue(6) } as unknown as Redis;

    expect(await checkVerifyIpLimit(redis, '1.2.3.4')).toBe(false);
  });
});
