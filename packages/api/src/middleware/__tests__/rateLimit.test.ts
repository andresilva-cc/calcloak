import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';

import { createRateLimiter } from '../rateLimit.js';

function makeMockRedis(evalResult = 1): {
  eval: ReturnType<typeof vi.fn>;
} & Partial<Redis> {
  return {
    eval: vi.fn().mockResolvedValue(evalResult),
  };
}

function makeApp(redis: Partial<Redis>) {
  const app = new Hono();
  app.use('*', createRateLimiter(redis as Redis));
  app.get('/test', c => c.json({ ok: true }));
  return app;
}

describe('createRateLimiter', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses redis.eval (Lua script) instead of separate incr+expire calls', async () => {
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    await app.request('/test', { headers: { 'X-Forwarded-For': '1.2.3.4' } });

    expect(redis.eval).toHaveBeenCalledOnce();
    // Must NOT have separate incr/expire methods
    expect((redis as Record<string, unknown>)['incr']).toBeUndefined();
    expect((redis as Record<string, unknown>)['expire']).toBeUndefined();
  });

  it('passes the key and window seconds to eval', async () => {
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    // Single IP: the proxy appended it as-is — rightmost = client IP.
    await app.request('/test', { headers: { 'X-Forwarded-For': '10.0.0.1' } });

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    const call = calls[0];
    // call[0] = script (string), call[1] = numkeys (1), call[2] = key, call[3] = windowSeconds
    expect(typeof call?.[0]).toBe('string');
    expect(call?.[1]).toBe(1);
    expect(call?.[2]).toBe('ratelimit:10.0.0.1');
    expect(call?.[3]).toBe('60');
  });

  it('allows requests when count is at or below the limit (60)', async () => {
    const redis = makeMockRedis(60);
    const app = makeApp(redis);

    const res = await app.request('/test', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(res.status).toBe(200);
  });

  it('returns 429 when count exceeds the limit', async () => {
    const redis = makeMockRedis(61);
    const app = makeApp(redis);

    const res = await app.request('/test', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
  });

  it('uses userId as key for authenticated requests', async () => {
    const redis = makeMockRedis(1);
    const app = new Hono<{ Variables: { user: { userId: string } } }>();
    app.use('*', async (c, next) => {
      c.set('user', { userId: 'user-abc-123' });
      await next();
    });
    app.use('*', createRateLimiter(redis as unknown as Redis));
    app.get('/test', c => c.json({ ok: true }));

    await app.request('/test');

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:user-abc-123');
  });

  it('uses rightmost IP from X-Forwarded-For for unauthenticated requests (trusted proxy model)', async () => {
    // The proxy appends the real client IP as the rightmost entry.
    // "192.168.1.1" is attacker-controlled; "10.0.0.1" is what the proxy appended.
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    await app.request('/test', { headers: { 'X-Forwarded-For': '192.168.1.1, 10.0.0.1' } });

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:10.0.0.1');
  });

  it('attacker prepending a spoofed IP does NOT bypass rate limiting', async () => {
    // If rate-limit bucket were based on the leftmost IP, an attacker could rotate
    // spoofed IPs in X-Forwarded-For to always get a fresh bucket.
    // With the rightmost (proxy-appended) IP, the bucket is always their real IP.
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    // Attacker sends spoofed first, the proxy appends real IP as last.
    await app.request('/test', { headers: { 'X-Forwarded-For': 'spoof, 10.0.0.1' } });
    // Attacker varies the spoof — but real IP (10.0.0.1) is unchanged.
    await app.request('/test', { headers: { 'X-Forwarded-For': 'different-spoof, 10.0.0.1' } });

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    // Both requests must land in the same bucket (10.0.0.1), not spoof or different-spoof.
    expect(calls[0]?.[2]).toBe('ratelimit:10.0.0.1');
    expect(calls[1]?.[2]).toBe('ratelimit:10.0.0.1');
  });

  it('uses "unknown" when no X-Forwarded-For header is present', async () => {
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    await app.request('/test');

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:unknown');
  });
});
