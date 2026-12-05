import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';

import { signAccessToken } from '../../auth/jwt.js';
import { AUTH_IP_LIMIT, createRateLimiter, IP_LIMIT, USER_LIMIT } from '../rateLimit.js';

const JWT_SECRET = 'a'.repeat(32);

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
    expect(call?.[2]).toBe('ratelimit:ip:10.0.0.1');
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
    expect(calls[0]?.[2]).toBe('ratelimit:user:user-abc-123');
  });

  it('uses rightmost IP from X-Forwarded-For for unauthenticated requests (trusted proxy model)', async () => {
    // The proxy appends the real client IP as the rightmost entry.
    // "192.168.1.1" is attacker-controlled; "10.0.0.1" is what the proxy appended.
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    await app.request('/test', { headers: { 'X-Forwarded-For': '192.168.1.1, 10.0.0.1' } });

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:ip:10.0.0.1');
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
    expect(calls[0]?.[2]).toBe('ratelimit:ip:10.0.0.1');
    expect(calls[1]?.[2]).toBe('ratelimit:ip:10.0.0.1');
  });

  it('uses "unknown" when no X-Forwarded-For header is present', async () => {
    const redis = makeMockRedis(1);
    const app = makeApp(redis);

    await app.request('/test');

    const calls = redis.eval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:ip:unknown');
  });

  describe('bucket selection before route auth runs', () => {
    beforeEach(() => {
      vi.stubEnv('JWT_SECRET', JWT_SECRET);
    });

    function makeFullPathApp(redis: Partial<Redis>) {
      const app = new Hono();
      app.use('*', createRateLimiter(redis as Redis));
      app.get('/v1/accounts', c => c.json({ ok: true }));
      app.post('/v1/auth/refresh', c => c.json({ ok: true }));
      app.post('/v1/auth/magic-link', c => c.json({ ok: true }));
      return app;
    }

    it('keys a request with a valid bearer token by user, not IP', async () => {
      const redis = makeMockRedis(1);
      const app = makeFullPathApp(redis);
      const token = await signAccessToken('user-1', 'user');

      await app.request('/v1/accounts', {
        headers: { 'Authorization': `Bearer ${token}`, 'X-Forwarded-For': '10.0.0.1' },
      });

      const calls = redis.eval.mock.calls as unknown as unknown[][];
      expect(calls[0]?.[2]).toBe('ratelimit:user:user-1');
    });

    it('two users behind the same IP get separate buckets', async () => {
      const redis = makeMockRedis(1);
      const app = makeFullPathApp(redis);
      const t1 = await signAccessToken('user-1', 'user');
      const t2 = await signAccessToken('user-2', 'user');

      await app.request('/v1/accounts', { headers: { 'Authorization': `Bearer ${t1}`, 'X-Forwarded-For': '10.0.0.1' } });
      await app.request('/v1/accounts', { headers: { 'Authorization': `Bearer ${t2}`, 'X-Forwarded-For': '10.0.0.1' } });

      const calls = redis.eval.mock.calls as unknown as unknown[][];
      expect(calls[0]?.[2]).toBe('ratelimit:user:user-1');
      expect(calls[1]?.[2]).toBe('ratelimit:user:user-2');
    });

    it('falls back to IP for an invalid or forged bearer token', async () => {
      const redis = makeMockRedis(1);
      const app = makeFullPathApp(redis);

      await app.request('/v1/accounts', {
        headers: { 'Authorization': 'Bearer not-a-jwt', 'X-Forwarded-For': '10.0.0.1' },
      });

      const calls = redis.eval.mock.calls as unknown as unknown[][];
      expect(calls[0]?.[2]).toBe('ratelimit:ip:10.0.0.1');
    });

    it('allows authenticated users up to USER_LIMIT, above the per-IP limit', async () => {
      expect(USER_LIMIT).toBeGreaterThan(IP_LIMIT);
      const token = await signAccessToken('user-1', 'user');

      const atLimit = makeFullPathApp(makeMockRedis(USER_LIMIT));
      const ok = await atLimit.request('/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
      expect(ok.status).toBe(200);

      const overLimit = makeFullPathApp(makeMockRedis(USER_LIMIT + 1));
      const limited = await overLimit.request('/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
      expect(limited.status).toBe(429);
    });

    it('unauthenticated requests are still capped at IP_LIMIT', async () => {
      const app = makeFullPathApp(makeMockRedis(IP_LIMIT + 1));
      const res = await app.request('/v1/accounts', { headers: { 'X-Forwarded-For': '10.0.0.1' } });
      expect(res.status).toBe(429);
    });

    it('puts /v1/auth/* in its own per-IP bucket, even with a valid bearer token', async () => {
      const redis = makeMockRedis(1);
      const app = makeFullPathApp(redis);
      const token = await signAccessToken('user-1', 'user');

      await app.request('/v1/auth/refresh', { method: 'POST', headers: { 'X-Forwarded-For': '10.0.0.1' } });
      await app.request('/v1/auth/magic-link', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'X-Forwarded-For': '10.0.0.1' },
      });

      const calls = redis.eval.mock.calls as unknown as unknown[][];
      expect(calls[0]?.[2]).toBe('ratelimit:auth:10.0.0.1');
      expect(calls[1]?.[2]).toBe('ratelimit:auth:10.0.0.1');
    });

    it('rate-limits the auth bucket at AUTH_IP_LIMIT', async () => {
      const app = makeFullPathApp(makeMockRedis(AUTH_IP_LIMIT + 1));
      const res = await app.request('/v1/auth/refresh', { method: 'POST', headers: { 'X-Forwarded-For': '10.0.0.1' } });
      expect(res.status).toBe(429);
    });
  });
});
