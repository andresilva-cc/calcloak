import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Redis } from 'ioredis';

// Mock pino so logger.debug/warn don't write to stdout in tests
vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ─── helpers ─────────────────────────────────────────────────────────────────

// setResult: undefined = 'OK' (default NX success), null = NX already set (duplicate), string = explicit
function makeRedis(overrides: Partial<{
  evalResult: number;
  evalThrows: boolean;
  existsResult: number;
  setResult: string | null | undefined;
  // evalResults: per-call sequence; first call = capKey, second call = breakerKey
  evalResults: number[];
}> = {}) {
  let evalCallIndex = 0;
  return {
    eval: vi.fn().mockImplementation(() => {
      if (overrides.evalThrows) return Promise.reject(new Error('Redis error'));
      if (overrides.evalResults) {
        const val = overrides.evalResults[evalCallIndex] ?? 1;
        evalCallIndex++;
        return Promise.resolve(val);
      }
      return Promise.resolve(overrides.evalResult ?? 1);
    }),
    exists: vi.fn().mockResolvedValue(overrides.existsResult ?? 0),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockImplementation(() => {
      // 'setResult' key present (even if null) means use that value explicitly;
      // missing key ('undefined') means default to 'OK'
      return Promise.resolve('setResult' in overrides ? overrides.setResult : 'OK');
    }),
  } as unknown as Redis;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('checkAndCountUserWebhook', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows when count is within cap', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN } = await import('../webhook-user-cap.js');
    // evalResult = 1 (first webhook of the minute)
    const redis = makeRedis({ evalResult: 1 });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: true, tripped: false });
    void WEBHOOK_USER_CAP_PER_MIN; // consumed to confirm import works
  });

  it('allows when count equals cap exactly', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalResult: WEBHOOK_USER_CAP_PER_MIN });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: true, tripped: false });
  });

  it('counts an over-cap minute once: later webhooks in the same minute do not touch the breaker', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalResults: [WEBHOOK_USER_CAP_PER_MIN + 5] });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: false, tripped: false });
    expect((redis['eval'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((redis['set'] as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('disallows and does not trip when count exceeds cap (first over-cap minute)', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN } = await import('../webhook-user-cap.js');
    // first eval = cap counter (cap+1), second eval = breaker counter (1 < CONSEC threshold of 3)
    const redis = makeRedis({ evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, 1] });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: false, tripped: false });
  });

  it('trips on WEBHOOK_USER_BREAKER_CONSEC consecutive over-cap minutes (first trip)', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC } = await import('../webhook-user-cap.js');
    // first eval = cap counter (cap+1), second eval = breaker counter (threshold)
    const redis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC],
      setResult: 'OK', // first NX set → first trip
    });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: false, tripped: true });
    // Paused key should have been SET with EX seconds NX (ioredis overload order)
    expect((redis['set'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      expect.stringContaining('paused'),
      '1',
      'EX',
      expect.any(Number),
      'NX',
    );
  });

  it('returns tripped=false on subsequent trips (NX set fails)', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC } = await import('../webhook-user-cap.js');
    const redis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC + 1],
      setResult: null, // NX already set → not first trip
    });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: false, tripped: false });
  });

  it('disallows when user is paused (EXISTS > 0)', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ existsResult: 1 });
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: false, tripped: false });
    // Should not call eval (short-circuit)
    expect((redis['eval'] as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('uses correct paused key format', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ existsResult: 0, evalResult: 1 });
    await checkAndCountUserWebhook(redis, 'user-abc');
    expect((redis['exists'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('webhook-user:user-abc:paused');
  });

  it('uses correct rate cap key format with minute bucket', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalResult: 1 });
    await checkAndCountUserWebhook(redis, 'user-abc');
    const expectedBucket = Math.floor(Date.now() / 60_000);
    const [, , key] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string];
    expect(key).toBe(`webhook-user:user-abc:${expectedBucket.toString()}`);
  });

  it('fails open — returns {allowed:true, tripped:false} on Redis error', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalThrows: true });
    // exists succeeds (0), eval throws
    (redis['exists'] as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    const result = await checkAndCountUserWebhook(redis, 'user-1');
    expect(result).toEqual({ allowed: true, tripped: false });
  });

  it('paused flag has TTL of WEBHOOK_USER_BACKOFF_SECONDS', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC, WEBHOOK_USER_BACKOFF_SECONDS } = await import('../webhook-user-cap.js');
    const redis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC],
      setResult: 'OK',
    });
    await checkAndCountUserWebhook(redis, 'user-1');
    // Order: key, value, 'EX', ttl, 'NX'
    const [, , , ttl] = (redis.set as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, string, string, number, string];
    expect(ttl).toBe(WEBHOOK_USER_BACKOFF_SECONDS);
  });

  it('breaker counter uses Lua atomic INCR+EXPIRE (second eval call targets breaker key)', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, 1] });
    await checkAndCountUserWebhook(redis, 'user-abc');
    // eval must have been called twice: once for cap key, once for breaker key
    expect((redis['eval'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    const [, , breakerKey] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[1] as unknown as [string, number, string];
    expect(breakerKey).toContain('breaker');
  });

  it('DELs the breaker counter on first trip so recovery after backoff does not immediately re-trip', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC } = await import('../webhook-user-cap.js');
    const redis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC],
      setResult: 'OK', // first trip
    });
    await checkAndCountUserWebhook(redis, 'user-1');
    // del must have been called with the breaker key
    expect((redis['del'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    const [delKey] = (redis.del as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string];
    expect(delKey).toContain('breaker');
  });

  it('does NOT DEL the breaker counter on a non-first trip (NX already set)', async () => {
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC } = await import('../webhook-user-cap.js');
    const redis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC + 1],
      setResult: null, // NX fails → not first trip
    });
    await checkAndCountUserWebhook(redis, 'user-1');
    expect((redis['del'] as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('recovery: after trip+backoff, one over-cap minute does NOT immediately re-trip (breaker was reset)', async () => {
    // Simulate the sequence:
    // 1. Trip fires → counter DEL'd → paused flag set with TTL
    // 2. Backoff expires → EXISTS returns 0 again
    // 3. User sends over-cap events → breaker counter starts fresh at 1 (below CONSEC) → not re-tripped
    const { checkAndCountUserWebhook, WEBHOOK_USER_CAP_PER_MIN, WEBHOOK_USER_BREAKER_CONSEC } = await import('../webhook-user-cap.js');

    // Step 1: trip fires
    const tripRedis = makeRedis({
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, WEBHOOK_USER_BREAKER_CONSEC],
      setResult: 'OK',
    });
    const tripResult = await checkAndCountUserWebhook(tripRedis, 'user-trip');
    expect(tripResult).toEqual({ allowed: false, tripped: true });
    expect((tripRedis['del'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce(); // counter was reset

    // Step 2+3: after backoff expires, one over-cap minute → breaker counter = 1, not re-tripped
    const recoveryRedis = makeRedis({
      existsResult: 0, // paused flag expired
      evalResults: [WEBHOOK_USER_CAP_PER_MIN + 1, 1], // breaker starts fresh at 1
    });
    const recoveryResult = await checkAndCountUserWebhook(recoveryRedis, 'user-trip');
    expect(recoveryResult).toEqual({ allowed: false, tripped: false }); // not re-tripped
  });

  it('per-user key isolation: user-A paused does not affect user-B', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    // user-A is paused (existsResult=1 only for user-A's key)
    const userARedis = makeRedis({ existsResult: 1 });
    const userBRedis = makeRedis({ existsResult: 0, evalResults: [1] });

    const resultA = await checkAndCountUserWebhook(userARedis, 'user-A');
    const resultB = await checkAndCountUserWebhook(userBRedis, 'user-B');

    expect(resultA).toEqual({ allowed: false, tripped: false });
    expect(resultB.allowed).toBe(true);
  });

  it('per-user key isolation: eval uses per-user key (not shared)', async () => {
    const { checkAndCountUserWebhook } = await import('../webhook-user-cap.js');
    const redis = makeRedis({ evalResults: [1] });
    await checkAndCountUserWebhook(redis, 'user-X');
    const [, , key] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string];
    expect(key).toContain('user-X');
    expect(key).not.toContain('user-Y');
  });
});
