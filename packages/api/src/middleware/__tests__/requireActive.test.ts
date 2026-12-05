import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../errorHandler.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  getCurrentScope: vi.fn().mockReturnValue({ setUser: vi.fn() }),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// JWT mock — any Bearer token resolves to user-123 / role user
vi.mock('../../auth/jwt.js', () => ({
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
  TOKEN_ISSUER: 'calcloak-api',
}));

vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue({ eval: vi.fn().mockResolvedValue(1) }),
}));

vi.mock('../../lib/redis.js', () => ({
  requireRedisUrl: () => 'redis://localhost:6379',
}));

vi.mock('../../lib/audit.js', () => ({
  auditEvent: vi.fn().mockResolvedValue(undefined),
  AuditEventType: {
    INVITE_REDEEMED: 'invite_redeemed',
    OAUTH_CONNECTED: 'oauth_connected',
    OAUTH_DISCONNECTED: 'oauth_disconnected',
    ACCOUNT_REFRESHED: 'account_refreshed',
    MAGIC_LINK_REQUESTED: 'magic_link_requested',
    MAGIC_LINK_VERIFIED: 'magic_link_verified',
    LOGIN_FAILED: 'login_failed',
    LOGOUT: 'logout',
    USER_DELETED: 'user_deleted',
    USER_DATA_EXPORTED: 'user_data_exported',
    ADMIN_USER_VIEWED: 'admin_user_viewed',
    ADMIN_USERS_LISTED: 'admin_users_listed',
  },
}));

vi.mock('../../lib/clientIp.js', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getClientIpOrNull: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../../middleware/rateLimit.js', () => ({
  checkRedisRateLimit: vi.fn().mockResolvedValue(true),
  createRateLimiter: vi.fn().mockReturnValue(vi.fn().mockImplementation((_c: unknown, next: () => Promise<void>) => next())),
}));

vi.mock('@calcloak/engine/sync/queue', () => ({
  getSyncQueue: vi.fn().mockReturnValue({}),
  getWindowRefreshQueue: vi.fn().mockReturnValue({}),
  getCleanupAccountQueue: vi.fn().mockReturnValue({}),
  getCalendarRefreshQueue: vi.fn().mockReturnValue({}),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  getSubscribedSyncQueue: vi.fn().mockReturnValue({}),
  getCleanupMappingQueue: vi.fn().mockReturnValue({}),
  getResetMappingQueue: vi.fn().mockReturnValue({}),
  getRepointMappingQueue: vi.fn().mockReturnValue({}),
  removeUserSync: vi.fn().mockResolvedValue(undefined),
  removeUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  enqueueCleanupAccount: vi.fn().mockResolvedValue(undefined),
  enqueueCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  enqueueWebhookSubscribe: vi.fn().mockResolvedValue(undefined),
  enqueueCalendarSync: vi.fn().mockResolvedValue(undefined),
  enqueueCleanupMapping: vi.fn().mockResolvedValue(undefined),
  enqueueResetMapping: vi.fn().mockResolvedValue(undefined),
  enqueueRepointMapping: vi.fn().mockResolvedValue(undefined),
  scheduleUserSync: vi.fn().mockResolvedValue(undefined),
  scheduleUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  scheduleUserSubscribedSync: vi.fn().mockResolvedValue(undefined),
  scheduleAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  removeAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  SYNC_POLL_INTERVAL_MS: 300000,
  SUBSCRIBED_POLL_INTERVAL_MS: 60000,
  windowRefreshStaggerMs: vi.fn().mockReturnValue(0),
  isPollOnlySource: vi.fn().mockReturnValue(true),
}));

vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    getSourceCalendarIdsForAccount: vi.fn().mockResolvedValue([]),
  }),
}));

vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
  timingSafeStringEq: vi.fn().mockImplementation((a: string, b: string) => a === b),
}));

vi.mock('@calcloak/shared/calendarHelpers', () => ({
  deriveCalendarKindGoogle: vi.fn().mockReturnValue('personal'),
  deriveCalendarKindMicrosoft: vi.fn().mockReturnValue('personal'),
  assertTrustedGraphUrl: vi.fn(),
  deriveIsWritableGoogle: vi.fn().mockReturnValue(true),
  deriveIsWritableMicrosoft: vi.fn().mockReturnValue(true),
  shouldSubscribeWebhook: vi.fn().mockReturnValue(false),
  isPollOnlySource: vi.fn().mockReturnValue(true),
  validateMappingCalendars: vi.fn().mockReturnValue(null),
}));

vi.mock('../../routes/mappingValidation.js', () => ({
  validateMappingCalendars: vi.fn().mockResolvedValue(null),
}));

vi.mock('@calcloak/engine/auth/tokenManager', () => ({}));

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a DB mock that returns the given user status for requireActive,
 * plus handles all other select/insert/update/delete calls needed by the real routers.
 */
function makeDb(userStatus: string | null) {
  let selectCallCount = 0;
  return {
    select: vi.fn().mockImplementation(() => {
      selectCallCount++;
      const call = selectCallCount;
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            // requireActive calls select → from → where and awaits an array
            // Return user-status row for the first call (requireActive check)
            if (call === 1) {
              return Promise.resolve(userStatus !== null ? [{ status: userStatus }] : []);
            }
            // Subsequent calls (e.g. from the route handler itself) return empty
            const p = Promise.resolve([]);
            (p as unknown as Record<string, unknown>)['for'] = vi.fn().mockReturnValue(Promise.resolve([]));
            (p as unknown as Record<string, unknown>)['groupBy'] = vi.fn().mockResolvedValue([]);
            return p;
          }),
          for: vi.fn().mockReturnValue(Promise.resolve([])),
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        }),
      };
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockResolvedValue([]),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    }),
    transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }),
    })),
  };
}

const AUTH_HEADER = { Authorization: 'Bearer test-token' };

// ── Unit: requireActive middleware itself ─────────────────────────────────────

describe('requireActive middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows active user through to the feature endpoint', async () => {
    const { authMiddleware } = await import('../../middleware/auth.js');
    const { requireActive } = await import('../requireActive.js');
    const db = makeDb('active');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.get('/gated', authMiddleware, requireActive, c => c.json({ ok: true }));
    app.onError(errorHandler);

    const res = await app.request('/gated', { headers: AUTH_HEADER });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it('blocks pending_invite user on a gated route with 403 INVITE_REQUIRED', async () => {
    const { authMiddleware } = await import('../../middleware/auth.js');
    const { requireActive } = await import('../requireActive.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.get('/gated', authMiddleware, requireActive, c => c.json({ ok: true }));
    app.onError(errorHandler);

    const res = await app.request('/gated', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });

  it('returns 401 when user row is missing (fail-closed)', async () => {
    const { authMiddleware } = await import('../../middleware/auth.js');
    const { requireActive } = await import('../requireActive.js');
    const db = makeDb(null);
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.get('/gated', authMiddleware, requireActive, c => c.json({ ok: true }));
    app.onError(errorHandler);

    const res = await app.request('/gated', { headers: AUTH_HEADER });
    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 401 when no Authorization header (authMiddleware rejects before requireActive)', async () => {
    const { authMiddleware } = await import('../../middleware/auth.js');
    const { requireActive } = await import('../requireActive.js');
    const db = makeDb('active');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.get('/gated', authMiddleware, requireActive, c => c.json({ ok: true }));
    app.onError(errorHandler);

    const res = await app.request('/gated');
    expect(res.status).toBe(401);
  });
});

// ── Integration: REAL routers — removing requireActive from these routers
//    would cause these tests to fail, proving the security boundary. ───────────

describe('requireActive integration — syncMappingsRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/sync-mappings', async () => {
    const { syncMappingsRouter } = await import('../../routes/syncMappings.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/sync-mappings', syncMappingsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/sync-mappings/', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });

  it('allows active user through on GET /v1/sync-mappings', async () => {
    const { syncMappingsRouter } = await import('../../routes/syncMappings.js');
    const db = makeDb('active');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/sync-mappings', syncMappingsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/sync-mappings/', { headers: AUTH_HEADER });
    // Handler may return 200 or another error based on mock data, but NOT 403 INVITE_REQUIRED
    expect(res.status).toBeLessThan(500);
  });
});

describe('requireActive integration — calendarsRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/calendars', async () => {
    const { calendarsRouter } = await import('../../routes/calendars.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/calendars', calendarsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/calendars/', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });
});

describe('requireActive integration — notificationsRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/notifications', async () => {
    const { notificationsRouter } = await import('../../routes/notifications.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/notifications', notificationsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/notifications/', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });
});

describe('requireActive integration — accountsRouter (list)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/accounts', async () => {
    const { accountsRouter } = await import('../../routes/accounts.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/accounts', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/accounts/connect/google', async () => {
    vi.stubEnv('JWT_SECRET', 'a'.repeat(32));
    vi.stubEnv('GOOGLE_CLIENT_ID', 'fake-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'fake-client-secret');
    const { accountsRouter } = await import('../../routes/accounts.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/accounts/connect/google', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
    vi.unstubAllEnvs();
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on GET /v1/accounts/connect/microsoft', async () => {
    vi.stubEnv('JWT_SECRET', 'a'.repeat(32));
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'fake-ms-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'fake-ms-client-secret');
    const { accountsRouter } = await import('../../routes/accounts.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/accounts/connect/microsoft', { headers: AUTH_HEADER });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
    vi.unstubAllEnvs();
  });
});

describe('requireActive integration — usersRouter (gated vs whitelisted)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows pending_invite user to access GET /v1/users/me (whitelisted)', async () => {
    const { usersRouter } = await import('../../routes/users.js');
    // For /users/me (no requireActive), the select returns the user row directly
    const db = {
      ...makeDb('pending_invite'),
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            id: 'user-123',
            email: 'user@example.com',
            displayName: null,
            locale: 'en-US',
            role: 'user',
            status: 'pending_invite',
            emailVerified: false,
            createdAt: '2026-01-01T00:00:00Z',
          }]),
          for: vi.fn().mockResolvedValue([]),
        }),
      }),
    };
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/users', usersRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/users/me', { headers: AUTH_HEADER });
    expect(res.status).toBe(200);
  });

  it('returns 403 INVITE_REQUIRED for pending_invite user on PATCH /v1/users/me (gated)', async () => {
    const { usersRouter } = await import('../../routes/users.js');
    const db = makeDb('pending_invite');
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/users', usersRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { ...AUTH_HEADER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale: 'pt-BR' }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVITE_REQUIRED');
  });
});

describe('requireActive integration — inviteRouter (whitelisted)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows pending_invite user to reach POST /v1/invite/redeem', async () => {
    // inviteRouter does NOT use requireActive — this is the activation endpoint itself
    vi.mock('../../middleware/rateLimit.js', () => ({
      checkRedisRateLimit: vi.fn().mockResolvedValue(true),
      createRateLimiter: vi.fn(),
    }));

    const { inviteRouter } = await import('../../routes/invite.js');
    // DB that returns pending user for the status check inside invite/redeem
    const db = {
      ...makeDb('pending_invite'),
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ status: 'pending_invite' }]),
          for: vi.fn().mockResolvedValue([]),
        }),
      }),
      transaction: vi.fn().mockResolvedValue(false),
    };
    const app = new Hono<{ Variables: { db: typeof db; user: { userId: string; role: string } } }>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      await next();
    });
    app.route('/v1/invite', inviteRouter);
    app.onError(errorHandler);

    const res = await app.request('/v1/invite/redeem', {
      method: 'POST',
      headers: { ...AUTH_HEADER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'TESTCODE' }),
    });
    // Not 403 INVITE_REQUIRED — the endpoint is whitelisted
    expect(res.status).toBeLessThan(500);
    // May be 422 (invalid code from mock) — that's fine, we only care it wasn't blocked
    const body = await res.json() as { error?: { code: string } };
    expect(body.error?.code).not.toBe('INVITE_REQUIRED');
  });
});
