import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Redis } from 'ioredis';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeFakeRedis(opts: {
  evalThrows?: boolean;
  getThrows?: boolean;
  setThrows?: boolean;
  evalResult?: number;
  getResult?: string | null;
  // undefined = use default 'OK'; null = explicit null (NX already set); string = use value
  setResult?: string | null | undefined;
  setResultExplicit?: boolean; // when true, use setResult as-is (even null)
} = {}) {
  return {
    eval: vi.fn().mockImplementation(() => {
      if (opts.evalThrows) return Promise.reject(new Error('Redis error'));
      return Promise.resolve(opts.evalResult ?? 1);
    }),
    get: vi.fn().mockImplementation(() => {
      if (opts.getThrows) return Promise.reject(new Error('Redis error'));
      return Promise.resolve(opts.getResult ?? null);
    }),
    set: vi.fn().mockImplementation(() => {
      if (opts.setThrows) return Promise.reject(new Error('Redis error'));
      return Promise.resolve(opts.setResultExplicit ? opts.setResult : (opts.setResult ?? 'OK'));
    }),
  } as unknown as Redis;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('provider-quota module', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // ─── incrementProviderQuota ───────────────────────────────────────────────

  describe('incrementProviderQuota', () => {
    it('calls redis.eval with INCRBY and correct key shape', async () => {
      const { incrementProviderQuota } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis();
      await incrementProviderQuota(redis, 'google', 5);

      expect(redis.eval).toHaveBeenCalledOnce();
      const [, numKeys, key, by, ttl] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string, string, string];
      expect(numKeys).toBe(1);
      expect(key).toBe('quota:google:20240601');
      expect(by).toBe('5');
      expect(Number(ttl)).toBe(172_800);
    });

    it('uses microsoft in the bucket key for microsoft provider', async () => {
      const { incrementProviderQuota } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis();
      await incrementProviderQuota(redis, 'microsoft', 3);

      const [, , key] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string];
      expect(key).toBe('quota:microsoft:20240601');
    });

    it('does not call redis when by <= 0', async () => {
      const { incrementProviderQuota } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis();
      await incrementProviderQuota(redis, 'google', 0);
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it('fails open — resolves without throwing when redis.eval rejects', async () => {
      const { incrementProviderQuota } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ evalThrows: true });
      await expect(incrementProviderQuota(redis, 'google', 1)).resolves.toBeUndefined();
    });

    it('sets EXPIRE only on first write (Lua count == by guard)', async () => {
      const { incrementProviderQuota } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis();
      await incrementProviderQuota(redis, 'google', 10);
      // Lua script is a string — just verify it contains the conditional EXPIRE
      const script = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as unknown as string;
      expect(script).toContain('EXPIRE');
      expect(script).toContain('INCRBY');
    });
  });

  // ─── getProviderQuotaCount ─────────────────────────────────────────────────

  describe('getProviderQuotaCount', () => {
    it('returns the numeric value from Redis', async () => {
      const { getProviderQuotaCount } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ getResult: '42' });
      const count = await getProviderQuotaCount(redis, 'google');
      expect(count).toBe(42);
    });

    it('returns 0 when key is missing (null)', async () => {
      const { getProviderQuotaCount } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ getResult: null });
      const count = await getProviderQuotaCount(redis, 'google');
      expect(count).toBe(0);
    });

    it('fails open — returns 0 when redis.get throws', async () => {
      const { getProviderQuotaCount } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ getThrows: true });
      const count = await getProviderQuotaCount(redis, 'google');
      expect(count).toBe(0);
    });

    it('queries the correct daily key', async () => {
      const { getProviderQuotaCount } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ getResult: null });
      await getProviderQuotaCount(redis, 'microsoft');
      expect(redis.get).toHaveBeenCalledWith('quota:microsoft:20240601');
    });
  });

  // ─── isQuotaTripped ────────────────────────────────────────────────────────
  // Note: PROVIDER_QUOTA_* constants are evaluated at module load time — env stubs
  // cannot change them after the first import. Tests use the default values:
  //   google: 1_000_000, microsoft: 1_000_000, ratio: 0.8 → threshold = 800_000

  describe('isQuotaTripped', () => {
    it('returns false when count is below threshold (default limits)', async () => {
      const { isQuotaTripped } = await import('../observability/provider-quota.js');
      // default google ceiling = 1_000_000, ratio = 0.8 → threshold = 800_000
      expect(isQuotaTripped(799_999, 'google')).toBe(false);
    });

    it('returns true when count equals the ceiling*ratio', async () => {
      const { isQuotaTripped } = await import('../observability/provider-quota.js');
      // 1_000_000 * 0.8 = 800_000
      expect(isQuotaTripped(800_000, 'google')).toBe(true);
    });

    it('returns true when count exceeds threshold', async () => {
      const { isQuotaTripped } = await import('../observability/provider-quota.js');
      expect(isQuotaTripped(900_000, 'google')).toBe(true);
    });

    it('uses microsoft-specific daily limit (same default: 1_000_000)', async () => {
      const { isQuotaTripped } = await import('../observability/provider-quota.js');
      // default microsoft ceiling = 1_000_000, ratio = 0.8 → threshold = 800_000
      expect(isQuotaTripped(800_000, 'microsoft')).toBe(true);
      expect(isQuotaTripped(799_999, 'microsoft')).toBe(false);
    });
  });

  // ─── tryTripQuotaBreaker ───────────────────────────────────────────────────

  describe('tryTripQuotaBreaker', () => {
    it('returns true when NX set succeeds (first trip of the day)', async () => {
      const { tryTripQuotaBreaker } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ setResult: 'OK' });
      const result = await tryTripQuotaBreaker(redis, 'google');
      expect(result).toBe(true);
    });

    it('returns false when key already exists (NX set returns null)', async () => {
      const { tryTripQuotaBreaker } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ setResult: null, setResultExplicit: true });
      const result = await tryTripQuotaBreaker(redis, 'google');
      expect(result).toBe(false);
    });

    it('fails open — returns false when redis.set throws', async () => {
      const { tryTripQuotaBreaker } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ setThrows: true });
      const result = await tryTripQuotaBreaker(redis, 'google');
      expect(result).toBe(false);
    });

    it('uses the correct tripped key with EX and NX flags (EX before NX per ioredis overload)', async () => {
      const { tryTripQuotaBreaker } = await import('../observability/provider-quota.js');
      const redis = makeFakeRedis({ setResult: 'OK' });
      await tryTripQuotaBreaker(redis, 'google');

      const [key, val, ex, ttl, nx] = (redis.set as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, string, string, number, string];
      expect(key).toBe('quota:google:tripped:20240601');
      expect(val).toBe('1');
      expect(ex).toBe('EX');
      expect(ttl).toBe(172_800);
      expect(nx).toBe('NX');
    });

    it('deduplicates: only returns true on the first NX set (mocked sequence)', async () => {
      const { tryTripQuotaBreaker } = await import('../observability/provider-quota.js');
      // Simulate first call → OK, second call → null (key already set)
      const redis = {
        set: vi.fn()
          .mockResolvedValueOnce('OK')
          .mockResolvedValueOnce(null),
      } as unknown as Redis;

      const first = await tryTripQuotaBreaker(redis, 'google');
      const second = await tryTripQuotaBreaker(redis, 'google');
      expect(first).toBe(true);
      expect(second).toBe(false);
    });
  });
});
