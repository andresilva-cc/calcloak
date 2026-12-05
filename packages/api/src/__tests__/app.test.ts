import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_JWT_SECRET = 'a'.repeat(32);
const VALID_ENCRYPTION_KEY = 'a'.repeat(64);
const VALID_DATABASE_URL = 'postgres://localhost/test';
const VALID_REDIS_URL = 'redis://localhost:6379';
const VALID_WEB_BASE_URL = 'http://localhost:5173';

// Mock the shared DB module so we don't need a real PostgreSQL connection
vi.mock('@calcloak/shared/db', () => ({
  getDb: vi.fn().mockReturnValue({
    execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
  }),
}));

// Mock crypto so accounts.ts can be imported without ENCRYPTION_KEY being set
vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
  timingSafeStringEq: (a: string, b: string): boolean => a === b,
}));

// Mock engine queue so accounts.ts can be imported without a real Redis connection
vi.mock('@calcloak/engine/sync/queue', () => ({
  getSyncQueue: vi.fn().mockReturnValue({}),
  getWindowRefreshQueue: vi.fn().mockReturnValue({}),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  getWebhookReauthorizeQueue: vi.fn().mockReturnValue({}),
  getCleanupMappingQueue: vi.fn().mockReturnValue({}),
  removeUserSync: vi.fn().mockResolvedValue(undefined),
  removeUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  scheduleUserSync: vi.fn().mockResolvedValue(undefined),
  scheduleUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  enqueueWebhookSubscribe: vi.fn().mockResolvedValue(undefined),
  enqueueWebhookReauthorize: vi.fn().mockResolvedValue(undefined),
  enqueueCleanupMapping: vi.fn().mockResolvedValue(undefined),
  enqueueCalendarSync: vi.fn().mockResolvedValue(undefined),
}));

// Mock webhook functions so accounts.ts can be imported without a live database
vi.mock('@calcloak/engine/sync/webhooks', () => ({
  createSubscriptionsForAccount: vi.fn().mockResolvedValue(undefined),
}));

// Mock ioredis so redis.ts can be imported without a live connection
vi.mock('ioredis', () => {
  const mockRedisInstance = {
    eval: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    on: vi.fn().mockReturnThis(),
    del: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
    ping: vi.fn().mockResolvedValue('PONG'),
  };
  const MockRedis = vi.fn().mockImplementation(() => mockRedisInstance);
  return { default: MockRedis, Redis: MockRedis };
});

// Mock engine repository so webhook routes can be imported
vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    getCalendarById: vi.fn().mockResolvedValue(null),
    getAccountById: vi.fn().mockResolvedValue(null),
  }),
}));

describe('Hono API app', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('createApp', () => {
    it('throws when DATABASE_URL is missing', async () => {
      vi.stubEnv('DATABASE_URL', undefined as unknown as string);
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/DATABASE_URL/);
    }, 15000);

    it('throws when JWT_SECRET is missing', async () => {
      vi.stubEnv('JWT_SECRET', undefined as unknown as string);
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/JWT_SECRET/);
    });

    it('throws when ENCRYPTION_KEY is missing', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/ENCRYPTION_KEY/);
    });

    it('throws when REDIS_URL is missing', async () => {
      vi.stubEnv('REDIS_URL', undefined as unknown as string);
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/REDIS_URL/);
    });

    it('throws when WEB_BASE_URL is missing', async () => {
      vi.stubEnv('WEB_BASE_URL', undefined as unknown as string);
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/WEB_BASE_URL/);
    });

    it('throws when WEB_BASE_URL is not a valid URL', async () => {
      vi.stubEnv('WEB_BASE_URL', 'not-a-url');
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/Invalid WEB_BASE_URL/);
    });

    it('throws when WEB_BASE_URL is http:// in production', async () => {
      vi.stubEnv('WEB_BASE_URL', 'http://app.example.com');
      vi.stubEnv('NODE_ENV', 'production');
      const { createApp } = await import('../index.js');
      expect(() => createApp()).toThrow(/https/);
    });

    it('accepts https:// WEB_BASE_URL in production', async () => {
      vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
      vi.stubEnv('NODE_ENV', 'production');
      const { createApp } = await import('../index.js');
      expect(() => createApp()).not.toThrow();
    });

    it('accepts http:// WEB_BASE_URL in development', async () => {
      vi.stubEnv('WEB_BASE_URL', 'http://localhost:5173');
      vi.stubEnv('NODE_ENV', 'development');
      const { createApp } = await import('../index.js');
      expect(() => createApp()).not.toThrow();
    });

    it('returns an app object when all required env vars are set', async () => {
      const { createApp } = await import('../index.js');
      const app = createApp();
      expect(app).toBeDefined();
    });

    it('calls getDb exactly once', async () => {
      const { getDb } = await import('@calcloak/shared/db');
      vi.mocked(getDb).mockClear();
      const { createApp } = await import('../index.js');
      createApp();
      expect(getDb).toHaveBeenCalledOnce();
      expect(getDb).toHaveBeenCalledWith(VALID_DATABASE_URL);
    });
  });
});

describe('GET /health', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 with status ok and timestamp', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; timestamp: string };
    expect(body.status).toBe('ok');
    expect(typeof body.timestamp).toBe('string');
    expect(() => new Date(body.timestamp)).not.toThrow();
  });

  it('does not require authentication', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
  });

  it('sets Cache-Control: no-store', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('returns Access-Control-Max-Age: 86400 on preflight requests', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health', {
      method: 'OPTIONS',
      headers: {
        'Origin': VALID_WEB_BASE_URL,
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(res.headers.get('access-control-max-age')).toBe('86400');
  });

  it('includes security headers on the health response', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toBe('default-src \'self\'');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns 401 in standard error format when Authorization header is missing', async () => {
    // authMiddleware is tested standalone — health check is public, protected routes are per-route
    const { authMiddleware } = await import('../middleware/auth.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.use('*', authMiddleware);
    testApp.get('/protected', c => c.json({ ok: true }));
    const res = await testApp.request('/protected');
    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.status).toBe(401);
  });

  it('returns 401 when Authorization header has an invalid token', async () => {
    const { authMiddleware } = await import('../middleware/auth.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.use('*', authMiddleware);
    testApp.get('/protected', c => c.json({ ok: true }));
    const res = await testApp.request('/protected', {
      headers: { Authorization: 'Bearer invalid.token.here' },
    });
    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('injects userId and role into context when a valid JWT is supplied', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { authMiddleware } = await import('../middleware/auth.js');
    const { Hono } = await import('hono');
    const testApp = new Hono<{ Variables: { user: { userId: string; role: string } } }>();
    testApp.use('*', authMiddleware);
    testApp.get('/protected', (c) => {
      const user = c.get('user');
      return c.json(user);
    });
    const token = await signAccessToken('user-abc', 'admin');
    const res = await testApp.request('/protected', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { userId: string; role: string };
    expect(body.userId).toBe('user-abc');
    expect(body.role).toBe('admin');
  });

  it('does not swallow downstream errors as 401', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { authMiddleware } = await import('../middleware/auth.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.onError((err, c) => c.json({ error: { code: 'INTERNAL_ERROR', message: err.message, status: 500 } }, 500));
    testApp.use('*', authMiddleware);
    testApp.get('/protected', () => {
      throw new Error('downstream handler error');
    });
    const token = await signAccessToken('user-xyz', 'user');
    const res = await testApp.request('/protected', {
      headers: { Authorization: `Bearer ${token}` },
    });
    // Must NOT be 401 — the downstream error should propagate, not be masked
    expect(res.status).toBe(500);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });
});

describe('errorHandler middleware', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 500 in standard error format for unhandled thrown errors', async () => {
    const { errorHandler } = await import('../middleware/errorHandler.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.onError(errorHandler);
    testApp.get('/boom', () => {
      throw new Error('something went wrong');
    });
    const res = await testApp.request('/boom');
    expect(res.status).toBe(500);
    const body = await res.json() as { error: { code: string; status: number; message: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.status).toBe(500);
    // No stack trace in the response body
    expect(JSON.stringify(body)).not.toContain('at ');
  });

  it('does not expose error stack trace in response', async () => {
    const { errorHandler } = await import('../middleware/errorHandler.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.onError(errorHandler);
    testApp.get('/boom', () => {
      throw new Error('internal details');
    });
    const res = await testApp.request('/boom');
    const text = await res.text();
    expect(text).not.toContain('internal details');
  });

  it('maps HTTPException 413 to PAYLOAD_TOO_LARGE without Sentry noise', async () => {
    const { errorHandler, ErrorCode } = await import('../middleware/errorHandler.js');
    const { Hono } = await import('hono');
    const { HTTPException } = await import('hono/http-exception');
    const testApp = new Hono();
    testApp.onError(errorHandler);
    testApp.post('/upload', () => {
      throw new HTTPException(413, { message: 'Request body too large' });
    });
    const res = await testApp.request('/upload', { method: 'POST' });
    expect(res.status).toBe(413);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe(ErrorCode.PAYLOAD_TOO_LARGE);
    expect(body.error.status).toBe(413);
  });
});

describe('notFound handler', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 404 with standard error shape for an undefined route', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/does-not-exist');
    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string; status: number; message: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.status).toBe(404);
    expect(typeof body.error.message).toBe('string');
  });
});

// ─── Microsoft ────validationToken validation ────────────────────────────────

describe('POST /v1/webhooks/microsoft — validationToken validation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 with token echoed for a valid UUID validationToken', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = '550e8400-e29b-41d4-a716-446655440000';
    const res = await app.request(`/v1/webhooks/microsoft?validationToken=${token}`, { method: 'POST' });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe(token);
  });

  it('returns 400 for a validationToken that contains control characters (\\r)', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    // Only control chars (\r, \n, \0) are rejected — arbitrary printable chars like <script> are allowed
    const token = 'abc\rdef';
    const res = await app.request(`/v1/webhooks/microsoft?validationToken=${encodeURIComponent(token)}`, { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.status).toBe(400);
  });

  it('returns 400 for a validationToken longer than 4096 characters', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = 'A'.repeat(4097);
    const res = await app.request(`/v1/webhooks/microsoft?validationToken=${token}`, { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.status).toBe(400);
  });

  it('returns 200 for a validationToken of exactly 4096 characters', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = 'A'.repeat(4096);
    const res = await app.request(`/v1/webhooks/microsoft?validationToken=${token}`, { method: 'POST' });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe(token);
  });

  it('returns 200 with + preserved when validationToken contains literal + (Microsoft base64 token)', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    // Microsoft sends base64 tokens with literal + characters in the URL query string.
    // A real HTTP client percent-encodes literal + as %2B. Hono's app.request() receives
    // the URL as-is, so we send %2B which must decode back to + in the response.
    const tokenWithPlus = 'abc+def+ghi=';
    const res = await app.request(`/v1/webhooks/microsoft?validationToken=abc%2Bdef%2Bghi=`, { method: 'POST' });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe(tokenWithPlus);
  });

  it('returns 200 when validationToken contains a space (spaces are allowed; only control chars are rejected)', async () => {
    // The old strict regex rejected spaces. The new implementation only blocks \r, \n, \0
    // and tokens over 4096 chars, so a space is now accepted. This also verifies that the
    // raw URL extraction (not c.req.query()) is used — c.req.query() decodes literal + as
    // space, but raw extraction preserves + as-is.
    const { createApp } = await import('../index.js');
    const app = createApp();
    const tokenWithActualSpace = 'abc%20def';
    const res = await app.request(
      `/v1/webhooks/microsoft?validationToken=${tokenWithActualSpace}`,
      { method: 'POST' },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('abc def');
  });
});

// ─── Redis-backed ─────rate limiter ──────────────────────────────────────────

describe('rateLimitMiddleware — Redis-backed', () => {
  let mockRedisEval: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);

    mockRedisEval = vi.fn().mockResolvedValue(1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('createRateLimiter accepts a redis parameter and calls eval atomically on each request', async () => {
    const { createRateLimiter } = await import('../middleware/rateLimit.js');
    const { Hono } = await import('hono');
    const mockRedis = { eval: mockRedisEval } as never;
    const testApp = new Hono();
    testApp.use('*', createRateLimiter(mockRedis));
    testApp.get('/ping', c => c.json({ pong: true }));
    const res = await testApp.request('/ping', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(res.status).toBe(200);
    expect(mockRedisEval).toHaveBeenCalledOnce();
    const calls = mockRedisEval.mock.calls as unknown as unknown[][];
    expect(calls[0]?.[2]).toBe('ratelimit:ip:1.2.3.4');
  });

  it('uses a Lua script (eval) for atomic INCR+EXPIRE — no separate incr/expire calls', async () => {
    const { createRateLimiter } = await import('../middleware/rateLimit.js');
    const { Hono } = await import('hono');
    mockRedisEval.mockResolvedValue(1);
    const mockRedis = { eval: mockRedisEval } as never;
    const testApp = new Hono();
    testApp.use('*', createRateLimiter(mockRedis));
    testApp.get('/ping', c => c.json({ pong: true }));

    await testApp.request('/ping', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(mockRedisEval).toHaveBeenCalledOnce();

    // second request — eval called again, still atomic
    mockRedisEval.mockResolvedValue(2);
    await testApp.request('/ping', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(mockRedisEval).toHaveBeenCalledTimes(2);
  });

  it('returns 429 when eval count exceeds limit', async () => {
    const { createRateLimiter } = await import('../middleware/rateLimit.js');
    const { Hono } = await import('hono');
    mockRedisEval.mockResolvedValue(61);
    const mockRedis = { eval: mockRedisEval } as never;
    const testApp = new Hono();
    testApp.use('*', createRateLimiter(mockRedis));
    testApp.get('/ping', c => c.json({ pong: true }));
    const res = await testApp.request('/ping', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
  });

  it('global limiter keys signed-in requests by user through createApp (regression: always keyed by IP)', async () => {
    const { Redis } = await import('ioredis');
    const redisInstance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn> })();
    redisInstance.eval.mockClear();
    redisInstance.eval.mockResolvedValue(1);
    const { signAccessToken } = await import('../auth/jwt.js');
    const token = await signAccessToken('user-42', 'user');

    const { createApp } = await import('../index.js');
    const app = createApp();
    await app.request('/health/live', { headers: { 'Authorization': `Bearer ${token}`, 'X-Forwarded-For': '10.0.0.1' } });

    const keys = (redisInstance.eval.mock.calls as unknown as unknown[][]).map(call => call[2]);
    expect(keys).toContain('ratelimit:user:user-42');
    expect(keys).not.toContain('ratelimit:ip:10.0.0.1');
  });

  it('createApp passes a Redis instance from getRedis to createRateLimiter', async () => {
    // Verify createApp() calls createRateLimiter with a Redis object (not zero arguments)
    const rateLimitModule = await import('../middleware/rateLimit.js');
    const createRateLimiterSpy = vi.spyOn(rateLimitModule, 'createRateLimiter');
    const { createApp } = await import('../index.js');
    createApp();
    expect(createRateLimiterSpy).toHaveBeenCalledOnce();
    const callArg = (createRateLimiterSpy.mock.calls as unknown as [unknown][])[0]?.[0];
    expect(callArg).toBeDefined();
  });

  it('rate-limit wrapper returns 429 with RATE_LIMITED body through createApp (regression: context-not-finalized)', async () => {
    // The ioredis mock factory creates a single mockRedisInstance shared by all callers of new Redis().
    // Override eval to return 61 (over the 60-request limit) BEFORE createApp() is imported,
    // so that the Redis instance created inside createApp() already has the overridden eval.
    const { Redis } = await import('ioredis');
    const redisInstance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn> })();
    redisInstance.eval.mockResolvedValue(61);

    const { createApp } = await import('../index.js');
    const app = createApp();

    // /health is a non-webhook route — it goes through the global rate limiter wrapper.
    // Before the fix, globalRateLimiter's return value was discarded; Hono threw
    // "Context is not finalized" and the onError handler turned it into a 500.
    const res = await app.request('/health', { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    expect(res.status).toBe(429);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
  });
});

// ─── Redis ─────SET NX for sync trigger rate limit ───────────────────────────

describe('POST /v1/sync/trigger — Redis NX rate limit', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('_clearTriggerRateLimit is no longer exported from syncMappings', async () => {
    const mod = await import('../routes/syncMappings.js') as Record<string, unknown>;
    expect(mod['_clearTriggerRateLimit']).toBeUndefined();
  });
});

// ─── Webhook ────token verification ──────────────────────────────────────────

describe('POST /v1/webhooks/google — channel token verification', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 and enqueues sync when channel token matches stored token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    // decrypt mock: strips 'encrypted:' prefix — so 'encrypted:valid-token-hex' → 'valid-token-hex'
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue({
        id: 'sub-1',
        calendarId: 'cal-1',
        channelToken: 'encrypted:valid-token-hex',
        provider: 'google',
        externalSubscriptionId: 'channel-abc',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }),
      getCalendarById: vi.fn().mockResolvedValue({ id: 'cal-1', accountId: 'acc-1' }),
      getAccountById: vi.fn().mockResolvedValue({ id: 'acc-1', userId: 'user-1' }),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/webhooks/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'valid-token-hex',
      },
    });
    expect(res.status).toBe(200);
    expect(enqueueCalendarSync).toHaveBeenCalled();
  });

  it('returns 200 silently and does not enqueue when channel token mismatches', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    // decrypt mock: strips 'encrypted:' prefix — so 'encrypted:stored-token' → 'stored-token'
    // incoming header 'wrong-token' does not match → discard
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue({
        id: 'sub-1',
        calendarId: 'cal-1',
        channelToken: 'encrypted:stored-token',
        provider: 'google',
        externalSubscriptionId: 'channel-abc',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }),
      getCalendarById: vi.fn().mockResolvedValue({ id: 'cal-1', accountId: 'acc-1' }),
      getAccountById: vi.fn().mockResolvedValue({ id: 'acc-1', userId: 'user-1' }),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/webhooks/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'wrong-token',
      },
    });
    expect(res.status).toBe(200);
    expect(enqueueCalendarSync).not.toHaveBeenCalled();
  });

  it('skips verification and proceeds when channelToken is null (pre-migration subscription)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue({
        id: 'sub-1',
        calendarId: 'cal-1',
        channelToken: null,
        provider: 'google',
        externalSubscriptionId: 'channel-abc',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }),
      getCalendarById: vi.fn().mockResolvedValue({ id: 'cal-1', accountId: 'acc-1' }),
      getAccountById: vi.fn().mockResolvedValue({ id: 'acc-1', userId: 'user-1' }),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/webhooks/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
      },
    });
    expect(res.status).toBe(200);
    expect(enqueueCalendarSync).toHaveBeenCalled();
  });
});

describe('POST /v1/webhooks/microsoft — clientState verification', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('enqueues sync when clientState matches stored channel_token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    // decrypt mock: strips 'encrypted:' prefix — 'encrypted:client-state-secret' → 'client-state-secret'
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([{
        id: 'sub-1',
        calendarId: 'cal-ms-1',
        channelToken: 'encrypted:client-state-secret',
        provider: 'microsoft',
        externalSubscriptionId: 'sub-ms-1',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }]),
      getCalendarsByIds: vi.fn().mockResolvedValue([{ id: 'cal-ms-1', accountId: 'acc-1' }]),
      getAccountsByIds: vi.fn().mockResolvedValue([{ id: 'acc-1', userId: 'user-1' }]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const body = JSON.stringify({
      value: [{ subscriptionId: 'sub-ms-1', clientState: 'client-state-secret' }],
    });
    const res = await app.request('/v1/webhooks/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(res.status).toBe(202);
    expect(enqueueCalendarSync).toHaveBeenCalled();
  });

  it('skips notification when clientState mismatches stored token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    // decrypt mock: strips 'encrypted:' prefix — 'encrypted:stored-secret' → 'stored-secret'
    // incoming 'wrong-secret' != 'stored-secret' → skip
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([{
        id: 'sub-1',
        calendarId: 'cal-ms-1',
        channelToken: 'encrypted:stored-secret',
        provider: 'microsoft',
        externalSubscriptionId: 'sub-ms-1',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }]),
      getCalendarsByIds: vi.fn().mockResolvedValue([{ id: 'cal-ms-1', accountId: 'acc-1' }]),
      getAccountsByIds: vi.fn().mockResolvedValue([{ id: 'acc-1', userId: 'user-1' }]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const body = JSON.stringify({
      value: [{ subscriptionId: 'sub-ms-1', clientState: 'wrong-secret' }],
    });
    const res = await app.request('/v1/webhooks/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(res.status).toBe(202);
    expect(enqueueCalendarSync).not.toHaveBeenCalled();
  });

  it('skips verification when channelToken is null (pre-migration subscription)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([{
        id: 'sub-1',
        calendarId: 'cal-ms-1',
        channelToken: null,
        provider: 'microsoft',
        externalSubscriptionId: 'sub-ms-1',
        resourceId: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      }]),
      getCalendarsByIds: vi.fn().mockResolvedValue([{ id: 'cal-ms-1', accountId: 'acc-1' }]),
      getAccountsByIds: vi.fn().mockResolvedValue([{ id: 'acc-1', userId: 'user-1' }]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.mocked(getSyncQueue).mockReturnValue({} as never);
    vi.mocked(enqueueCalendarSync).mockResolvedValue(undefined as never);

    const { createApp } = await import('../index.js');
    const app = createApp();
    const body = JSON.stringify({
      value: [{ subscriptionId: 'sub-ms-1', clientState: 'anything' }],
    });
    const res = await app.request('/v1/webhooks/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(res.status).toBe(202);
    expect(enqueueCalendarSync).toHaveBeenCalled();
  });
});

// ─── /health dependency-check paths ──────────────────────────────────────────

describe('GET /health — dependency checks', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
    // Reset shared Redis mock so eval returns 1 (under rate-limit threshold)
    const { Redis } = await import('ioredis');
    const instance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn> })();
    instance.eval.mockReset();
    instance.eval.mockResolvedValue(1);
    instance.ping.mockReset();
    instance.ping.mockResolvedValue('PONG');
    // Reset DB mock to resolved state so prior tests don't bleed through
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('returns 200 with db=ok and redis=ok on happy path', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json() as { db: string; redis: string; commit: string };
    expect(body.db).toBe('ok');
    expect(body.redis).toBe('ok');
    expect(typeof body.commit).toBe('string');
  });

  it('returns 503 when DB probe rejects', async () => {
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockRejectedValue(new Error('db connection refused')),
    } as never);
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body = await res.json() as { db: string; redis: string };
    expect(body.db).toBe('fail');
    expect(body.redis).toBe('ok');
  });

  it('returns 503 when Redis probe rejects', async () => {
    const { Redis } = await import('ioredis');
    const instance = new (Redis as unknown as new () => { ping: ReturnType<typeof vi.fn>; eval: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; del: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> })();
    instance.ping.mockRejectedValueOnce(new Error('redis down'));
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body = await res.json() as { db: string; redis: string };
    expect(body.db).toBe('ok');
    expect(body.redis).toBe('fail');
  });

  it('returns 503 when DB probe hangs past PROBE_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const { getDb } = await import('@calcloak/shared/db');
    // A promise that never resolves — simulates a hung DB connection
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockReturnValue(new Promise(() => { /* never resolves */ })),
    } as never);
    const { createApp } = await import('../index.js');
    const app = createApp();
    const reqPromise = app.request('/health');
    // Advance past the 1 s probe timeout
    await vi.advanceTimersByTimeAsync(1100);
    const res = await reqPromise;
    expect(res.status).toBe(503);
    const body = await res.json() as { db: string };
    expect(body.db).toBe('fail');
  });
});

// ─── GET /v1/admin/engine-heartbeat ──────────────────────────────────────────

describe('GET /v1/admin/engine-heartbeat', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
    // Reset shared Redis mock so eval returns 1 (under rate-limit threshold)
    const { Redis } = await import('ioredis');
    const instance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn> })();
    instance.eval.mockReset();
    instance.eval.mockResolvedValue(1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 403 for non-admin user', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('user-1', 'user');
    const res = await app.request('/v1/admin/engine-heartbeat', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 404 with healthy:false when no heartbeat row exists', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    vi.mocked(createRepository).mockReturnValue({
      getHeartbeat: vi.fn().mockResolvedValue(undefined),
    } as never);
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/engine-heartbeat', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = await res.json() as { healthy: boolean; service: string };
    expect(body.healthy).toBe(false);
    expect(body.service).toBe('engine');
  });

  it('returns 200 with healthy:true and staleSeconds < 300 for a fresh heartbeat', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const recentDate = new Date(Date.now() - 15_000); // 15 s ago
    vi.mocked(createRepository).mockReturnValue({
      getHeartbeat: vi.fn().mockResolvedValue({
        service: 'engine',
        lastHeartbeatAt: recentDate,
        pid: 1234,
        commitSha: 'abc123',
        updatedAt: recentDate,
      }),
    } as never);
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/engine-heartbeat', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { service: string; staleSeconds: number; healthy: boolean };
    expect(body.service).toBe('engine');
    expect(body.healthy).toBe(true);
    expect(body.staleSeconds).toBeLessThan(300);
  });

  it('returns 200 with healthy:false when heartbeat row is stale (> 300 s old)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const staleDate = new Date(Date.now() - 400_000); // ~400 s ago
    vi.mocked(createRepository).mockReturnValue({
      getHeartbeat: vi.fn().mockResolvedValue({
        service: 'engine',
        lastHeartbeatAt: staleDate,
        pid: 1234,
        commitSha: 'abc123',
        updatedAt: staleDate,
      }),
    } as never);
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/engine-heartbeat', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { healthy: boolean; staleSeconds: number };
    expect(body.healthy).toBe(false);
    expect(body.staleSeconds).toBeGreaterThanOrEqual(300);
  });
});

describe('securityHeaders middleware', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('adds all required security headers', async () => {
    const { securityHeaders } = await import('../middleware/security.js');
    const { Hono } = await import('hono');
    const testApp = new Hono();
    testApp.use('*', securityHeaders);
    testApp.get('/test', c => c.json({ ok: true }));
    const res = await testApp.request('/test');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toBe('default-src \'self\'');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});

// ─── requireAdmin middleware ──────────────────────────────────────────────────

describe('requireAdmin middleware', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 with UNAUTHORIZED when no auth header is supplied', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/admin/metrics');
    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 403 with FORBIDDEN for a user with role=user', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('user-1', 'user');
    const res = await app.request('/v1/admin/metrics', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('passes through to the handler for role=admin', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/metrics', {
      headers: { Authorization: `Bearer ${token}` },
    });
    // 200 means requireAdmin passed; actual data is unimportant here
    expect(res.status).toBe(200);
  });

  it('existing engine-heartbeat route still returns 403 for non-admin (requireAdmin not broken)', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('user-1', 'user');
    const res = await app.request('/v1/admin/engine-heartbeat', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });
});

// ─── GET /v1/admin/users (list) ───────────────────────────────────────────────

// Walks Drizzle SQL AST via queryChunks to find a column reference by name.
function whereReferencesColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    if (typeof n['name'] === 'string' && n['name'] === columnName) return true;
    const chunks = n['queryChunks'];
    if (Array.isArray(chunks)) {
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  return false;
}

describe('GET /v1/admin/users', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
    const { Redis } = await import('ioredis');
    const instance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn> })();
    instance.eval.mockReset();
    instance.eval.mockResolvedValue(1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 without auth', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/admin/users');
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('user-1', 'user');
    const res = await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns paginated user list with accountCount and syncMappingCount', async () => {
    const userRows = [
      { id: 'u1', email: 'alice@example.com', displayName: 'Alice', role: 'user', createdAt: '2024-01-01T00:00:00.000Z', accountCount: 2, syncMappingCount: 1 },
      { id: 'u2', email: 'bob@example.com', displayName: 'Bob', role: 'user', createdAt: '2024-01-02T00:00:00.000Z', accountCount: 0, syncMappingCount: 0 },
    ];
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                offset: () => Promise.resolve(userRows),
              }),
            }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { users: unknown[]; hasMore: boolean };
    expect(Array.isArray(body.users)).toBe(true);
    expect(body.hasMore).toBe(false);
    expect((body.users as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'u1', email: 'alice@example.com' });
  });

  it('sets hasMore=true when limit+1 rows are returned', async () => {
    // Return 51 rows for default limit of 50
    const manyRows = Array.from({ length: 51 }, (_, i) => ({
      id: `u${i}`,
      email: `user${i}@example.com`,
      displayName: null,
      role: 'user',
      createdAt: '2024-01-01T00:00:00.000Z',
      accountCount: 0,
      syncMappingCount: 0,
    }));
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                offset: () => Promise.resolve(manyRows),
              }),
            }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users?limit=50', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { users: unknown[]; hasMore: boolean };
    expect(body.hasMore).toBe(true);
    expect(body.users.length).toBe(50);
  });

  it('does NOT include passwordHash or featureFlags in user list output', async () => {
    const rowWithSecrets = [{
      id: 'u1',
      email: 'alice@example.com',
      displayName: 'Alice',
      role: 'user',
      createdAt: '2024-01-01T00:00:00.000Z',
      accountCount: 0,
      syncMappingCount: 0,
      // These should never appear in the response even if injected:
      passwordHash: 'secret-hash',
      featureFlags: { beta: true },
    }];
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                offset: () => Promise.resolve(rowWithSecrets),
              }),
            }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as { users: Array<Record<string, unknown>> };
    const serialized = JSON.stringify(body.users);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('featureFlags');
    expect(serialized).not.toContain('secret-hash');
  });

  it('caps ?limit=200 at MAX_LIMIT=100', async () => {
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                offset: () => Promise.resolve([]),
              }),
            }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users?limit=200', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { limit: number };
    expect(body.limit).toBe(100);
  });

  it('applies ilike predicate on users.email when ?email= is present', async () => {
    let capturedWhereArg: unknown;
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: (whereArg: unknown) => {
            capturedWhereArg = whereArg;
            return {
              orderBy: () => ({
                limit: () => ({
                  offset: () => Promise.resolve([]),
                }),
              }),
            };
          },
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    await app.request('/v1/admin/users?email=alice', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(whereReferencesColumn(capturedWhereArg, 'email')).toBe(true);
  });

  it('passes undefined where predicate when ?email= is absent', async () => {
    let capturedWhereArg: unknown = 'NOT_SET';
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: (whereArg: unknown) => {
            capturedWhereArg = whereArg;
            return {
              orderBy: () => ({
                limit: () => ({
                  offset: () => Promise.resolve([]),
                }),
              }),
            };
          },
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(capturedWhereArg).toBeUndefined();
  });

  it('escapes _ in email search so it matches literally (not as wildcard)', async () => {
    let capturedWhereArg: unknown;
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: (whereArg: unknown) => {
            capturedWhereArg = whereArg;
            return {
              orderBy: () => ({
                limit: () => ({
                  offset: () => Promise.resolve([]),
                }),
              }),
            };
          },
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    await app.request('/v1/admin/users?email=alice_smith', {
      headers: { Authorization: `Bearer ${token}` },
    });
    // Predicate must reference the email column
    expect(whereReferencesColumn(capturedWhereArg, 'email')).toBe(true);
    // Walk queryChunks to find the pattern string; it must contain \_ (escaped) not bare _
    function findStringInChunks(obj: unknown): string | undefined {
      if (!obj || typeof obj !== 'object') return undefined;
      const n = obj as Record<string, unknown>;
      const chunks = n['queryChunks'];
      if (!Array.isArray(chunks)) return undefined;
      for (const chunk of chunks as unknown[]) {
        if (typeof chunk === 'string' && chunk.includes('alice')) return chunk;
        const found = findStringInChunks(chunk);
        if (found) return found;
      }
      return undefined;
    }
    const pattern = findStringInChunks(capturedWhereArg);
    expect(pattern).toBeDefined();
    expect(pattern).toContain('\\_');
    expect(pattern).not.toMatch(/%alice_smith%/);
  });

  it('writes ADMIN_USERS_LISTED audit event on list request', async () => {
    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });

    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                offset: () => Promise.resolve([]),
              }),
            }),
          }),
        }),
      }),
      insert: insertMock,
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users?email=alice&limit=10', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(insertMock).toHaveBeenCalled();
    }, { timeout: 500 });
    const firstCallArg = (insertValuesMock.mock.calls as unknown as unknown[][])[0]?.[0] as { eventType: string; metadata: Record<string, unknown> } | undefined;
    expect(firstCallArg?.eventType).toBe('admin_users_listed');
    expect(firstCallArg?.metadata).toMatchObject({ email: 'alice', limit: 10 });
  });
});

// ─── GET /v1/admin/users/:id ──────────────────────────────────────────────────

describe('GET /v1/admin/users/:id', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('ENCRYPTION_KEY', VALID_ENCRYPTION_KEY);
    vi.stubEnv('DATABASE_URL', VALID_DATABASE_URL);
    vi.stubEnv('REDIS_URL', VALID_REDIS_URL);
    vi.stubEnv('WEB_BASE_URL', VALID_WEB_BASE_URL);
    vi.stubEnv('PORT', '0');
    const { Redis } = await import('ioredis');
    const instance = new (Redis as unknown as new () => { eval: ReturnType<typeof vi.fn> })();
    instance.eval.mockReset();
    instance.eval.mockResolvedValue(1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 without auth', async () => {
    const { createApp } = await import('../index.js');
    const app = createApp();
    const res = await app.request('/v1/admin/users/user-1');
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin', async () => {
    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('user-1', 'user');
    const res = await app.request('/v1/admin/users/user-1', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 404 when user not found', async () => {
    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => Promise.resolve([]),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users/nonexistent-id', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns user support view with accounts, calendars, syncMappings, syncHistory', async () => {
    const userRow = { id: 'u1', email: 'alice@example.com', displayName: 'Alice', role: 'user', createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z' };
    const accountRow = { id: 'acc-1', provider: 'google', email: 'alice@gmail.com', status: 'active', createdAt: '2024-01-01T00:00:00.000Z' };
    const calendarRow = { id: 'cal-1', accountId: 'acc-1', name: 'My Calendar', calendarKind: 'primary', isWritable: true, createdAt: '2024-01-01T00:00:00.000Z' };
    const mappingRow = {
      id: 'map-1', name: 'Work to Personal', sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2',
      bidirectional: false, busyBlockType: 'default', pausedAt: null, pausedReason: null,
      createdAt: '2024-01-01T00:00:00.000Z', deletedAt: null,
    };
    const historyRow = {
      id: 'hist-1', syncMappingId: 'map-1', direction: 'forward', trigger: 'webhook',
      eventsProcessed: 5, eventsCreated: 3, eventsUpdated: 1, eventsDeleted: 0,
      outcome: 'success', errorSummary: null,
      startedAt: new Date('2024-01-01T10:00:00.000Z'), completedAt: new Date('2024-01-01T10:00:01.000Z'),
    };

    // Build a sequential select mock: call 1=users, 2=accounts, 3=calendars, 4=syncMappings, 5=syncHistory
    let selectCallCount = 0;
    const sequences = [[userRow], [accountRow], [calendarRow], [mappingRow], [historyRow]];

    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockImplementation(() => {
        const data = sequences[selectCallCount] ?? [];
        selectCallCount++;
        return {
          from: () => ({
            where: (_cond: unknown) => ({
              orderBy: () => ({
                limit: () => Promise.resolve(data),
              }),
              then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
            }),
            then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
          }),
        };
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users/u1', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      user: Record<string, unknown>;
      accounts: Array<Record<string, unknown>>;
      calendars: Array<Record<string, unknown>>;
      syncMappings: Array<Record<string, unknown>>;
      syncHistory: Array<Record<string, unknown>>;
    };
    expect(body.user.id).toBe('u1');
    expect(body.user.email).toBe('alice@example.com');
    expect(Array.isArray(body.accounts)).toBe(true);
    expect(Array.isArray(body.calendars)).toBe(true);
    expect(Array.isArray(body.syncMappings)).toBe(true);
    expect(Array.isArray(body.syncHistory)).toBe(true);
  });

  it('does NOT include secret columns in user detail (passwordHash, featureFlags, accessToken, refreshToken, syncToken, reverseSyncToken)', async () => {
    // Seed rows that contain secret columns — they must be absent from the response
    const userRowWithSecrets = {
      id: 'u1', email: 'alice@example.com', displayName: 'Alice', role: 'user',
      createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z',
      passwordHash: 'SHOULD_NOT_APPEAR', featureFlags: { secret: true },
    };
    const accountRowWithSecrets = {
      id: 'acc-1', provider: 'google', email: 'alice@gmail.com', status: 'active',
      createdAt: '2024-01-01T00:00:00.000Z',
      accessToken: 'TOKEN_SHOULD_NOT_APPEAR',
      refreshToken: 'REFRESH_SHOULD_NOT_APPEAR',
      tokenExpiry: 9999999999,
    };
    const calendarRowWithSecrets = {
      id: 'cal-1', accountId: 'acc-1', name: 'My Calendar', calendarKind: 'primary', isWritable: true,
      createdAt: '2024-01-01T00:00:00.000Z',
      syncToken: 'SYNC_TOKEN_SHOULD_NOT_APPEAR',
    };
    const mappingRowWithSecrets = {
      id: 'map-1', name: null, sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2',
      bidirectional: false, busyBlockType: 'default', pausedAt: null, pausedReason: null,
      createdAt: '2024-01-01T00:00:00.000Z', deletedAt: null,
      reverseSyncToken: 'REVERSE_TOKEN_SHOULD_NOT_APPEAR',
    };

    let selectCallCount2 = 0;
    const sequences2 = [
      [userRowWithSecrets],
      [accountRowWithSecrets],
      [calendarRowWithSecrets],
      [mappingRowWithSecrets],
      [],
    ];

    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockImplementation(() => {
        const data = sequences2[selectCallCount2] ?? [];
        selectCallCount2++;
        return {
          from: () => ({
            where: (_cond: unknown) => ({
              orderBy: () => ({
                limit: () => Promise.resolve(data),
              }),
              then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
            }),
            then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
          }),
        };
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users/u1', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const responseText = await res.text();
    expect(responseText).not.toContain('passwordHash');
    expect(responseText).not.toContain('featureFlags');
    expect(responseText).not.toContain('SHOULD_NOT_APPEAR');
    expect(responseText).not.toContain('TOKEN_SHOULD_NOT_APPEAR');
    expect(responseText).not.toContain('REFRESH_SHOULD_NOT_APPEAR');
    expect(responseText).not.toContain('SYNC_TOKEN_SHOULD_NOT_APPEAR');
    expect(responseText).not.toContain('REVERSE_TOKEN_SHOULD_NOT_APPEAR');
    expect(responseText).not.toContain('tokenExpiry');
    expect(responseText).not.toContain('syncToken');
    expect(responseText).not.toContain('reverseSyncToken');
  });

  it('writes ADMIN_USER_VIEWED audit event on successful user detail view', async () => {
    const userRow = {
      id: 'u1', email: 'alice@example.com', displayName: 'Alice', role: 'user',
      createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z',
    };

    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });

    let selectCallCount3 = 0;
    const sequences3 = [[userRow], [], [], [], []];

    const { getDb } = await import('@calcloak/shared/db');
    vi.mocked(getDb).mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      select: vi.fn().mockImplementation(() => {
        const data = sequences3[selectCallCount3] ?? [];
        selectCallCount3++;
        return {
          from: () => ({
            where: (_cond: unknown) => ({
              orderBy: () => ({
                limit: () => Promise.resolve(data),
              }),
              then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
            }),
            then: (resolve: (v: unknown) => void) => Promise.resolve(data).then(resolve),
          }),
        };
      }),
      insert: insertMock,
    } as never);

    const { signAccessToken } = await import('../auth/jwt.js');
    const { createApp } = await import('../index.js');
    const app = createApp();
    const token = await signAccessToken('admin-1', 'admin');
    const res = await app.request('/v1/admin/users/u1', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(insertMock).toHaveBeenCalled();
    }, { timeout: 500 });
    const firstCallArg = (insertValuesMock.mock.calls as unknown as unknown[][])[0]?.[0] as { eventType: string; metadata: Record<string, unknown> } | undefined;
    expect(firstCallArg?.eventType).toBe('admin_user_viewed');
    expect(firstCallArg?.metadata).toMatchObject({ viewedUserId: 'u1' });
  });
});
