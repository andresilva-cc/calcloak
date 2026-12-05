import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { incrementWebhookArrival, sumWebhookArrivals, WEBHOOK_ARRIVAL_WINDOW_MINUTES } from '../observability/webhook-metrics.js';

import type { Redis } from 'ioredis';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeBuckets(values: Record<string, string | null>) {
  return {
    eval: vi.fn(),
    mget: vi.fn().mockImplementation((...keys: string[]) =>
      Promise.resolve(keys.map(k => values[k] ?? null)),
    ),
  } as unknown as Redis;
}

function makeFakeRedis(opts: { evalThrows?: boolean } = {}) {
  return {
    eval: vi.fn().mockImplementation(() => {
      if (opts.evalThrows) {
        return Promise.reject(new Error('Redis connection refused'));
      }
      return Promise.resolve(1);
    }),
    mget: vi.fn().mockResolvedValue([]),
  } as unknown as Redis;
}

// ─── incrementWebhookArrival ──────────────────────────────────────────────────

describe('incrementWebhookArrival', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls redis.eval with the correct bucket key and TTL', async () => {
    const redis = makeFakeRedis();
    await incrementWebhookArrival(redis, 'google');

    expect(redis.eval).toHaveBeenCalledOnce();
    const [script, numKeys, key, ttl] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string, string];
    expect(numKeys).toBe(1);
    // Key format: webhook-arrivals:{provider}:{bucket}
    const expectedBucket = Math.floor(Date.now() / 60_000);
    expect(key).toBe(`webhook-arrivals:google:${expectedBucket.toString()}`);
    // TTL = (WEBHOOK_ARRIVAL_WINDOW_MINUTES + 2) * 60
    const expectedTtl = (WEBHOOK_ARRIVAL_WINDOW_MINUTES + 2) * 60;
    expect(ttl).toBe(String(expectedTtl));
    expect(typeof script).toBe('string');
  });

  it('uses the correct provider in the bucket key', async () => {
    const redis = makeFakeRedis();
    await incrementWebhookArrival(redis, 'microsoft');

    const [, , key] = (redis.eval as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, number, string, string];
    expect(key).toContain(':microsoft:');
  });

  it('fails open — resolves without throwing when redis.eval rejects', async () => {
    const redis = makeFakeRedis({ evalThrows: true });
    // Must not throw
    await expect(incrementWebhookArrival(redis, 'google')).resolves.toBeUndefined();
  });
});

// ─── sumWebhookArrivals ───────────────────────────────────────────────────────

describe('sumWebhookArrivals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 0 when all buckets are null (no arrivals)', async () => {
    const redis = {
      mget: vi.fn().mockResolvedValue(Array.from({ length: WEBHOOK_ARRIVAL_WINDOW_MINUTES }, () => null)),
    } as unknown as Redis;

    const result = await sumWebhookArrivals(redis, 'google', WEBHOOK_ARRIVAL_WINDOW_MINUTES);
    expect(result).toBe(0);
  });

  it('sums numeric bucket values, treating null as 0', async () => {
    const now = Math.floor(Date.now() / 60_000);
    const bucketValues: Record<string, string | null> = {
      [`webhook-arrivals:google:${now.toString()}`]: '5',
      [`webhook-arrivals:google:${(now - 1).toString()}`]: '3',
      [`webhook-arrivals:google:${(now - 2).toString()}`]: null,
    };
    const redis = makeBuckets(bucketValues);

    const result = await sumWebhookArrivals(redis, 'google', 3);
    expect(result).toBe(8);
  });

  it('queries exactly windowMinutes keys', async () => {
    const redis = {
      mget: vi.fn().mockResolvedValue([]),
    } as unknown as Redis;

    const windowMinutes = 5;
    await sumWebhookArrivals(redis, 'google', windowMinutes);

    const keysPassedToMget = (redis.mget as ReturnType<typeof vi.fn>).mock.calls[0] as string[];
    expect(keysPassedToMget).toHaveLength(windowMinutes);
  });

  it('queries bucket keys for the correct provider', async () => {
    const redis = {
      mget: vi.fn().mockResolvedValue([]),
    } as unknown as Redis;

    await sumWebhookArrivals(redis, 'microsoft', 3);

    const keys = (redis.mget as ReturnType<typeof vi.fn>).mock.calls[0] as string[];
    for (const key of keys) {
      expect(key).toContain(':microsoft:');
    }
  });

  it('covers the last windowMinutes buckets starting from current', async () => {
    const now = Math.floor(Date.now() / 60_000);
    const redis = {
      mget: vi.fn().mockResolvedValue([]),
    } as unknown as Redis;

    await sumWebhookArrivals(redis, 'google', 3);

    const keys = (redis.mget as ReturnType<typeof vi.fn>).mock.calls[0] as string[];
    const buckets = keys.map(k => Number(k.split(':')[2]));
    expect(buckets).toContain(now);
    expect(buckets).toContain(now - 1);
    expect(buckets).toContain(now - 2);
  });

  it('returns 0 without calling mget when windowMinutes === 0 (empty key guard)', async () => {
    const redis = {
      mget: vi.fn(),
    } as unknown as Redis;

    const result = await sumWebhookArrivals(redis, 'google', 0);
    expect(result).toBe(0);
    expect(redis.mget).not.toHaveBeenCalled();
  });
});
