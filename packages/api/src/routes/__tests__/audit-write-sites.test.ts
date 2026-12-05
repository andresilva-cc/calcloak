/**
 * Tests that audit events are written at the correct write sites.
 * Uses module mocking to intercept auditEvent calls.
 */

import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../../middleware/errorHandler.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

const auditEventMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../../lib/audit.js', () => ({
  auditEvent: auditEventMock,
  AuditEventType: {
    LOGIN_FAILED: 'login_failed',
    LOGOUT: 'logout',
    MAGIC_LINK_REQUESTED: 'magic_link_requested',
    MAGIC_LINK_VERIFIED: 'magic_link_verified',
    INVITE_REDEEMED: 'invite_redeemed',
    USER_DELETED: 'user_deleted',
    OAUTH_CONNECTED: 'oauth_connected',
    OAUTH_DISCONNECTED: 'oauth_disconnected',
    ACCOUNT_REFRESHED: 'account_refreshed',
  },
}));

vi.mock('../../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('access-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
  TOKEN_ISSUER: 'calcloak-api',
}));

vi.mock('../../auth/sessions.js', () => ({
  createSession: vi.fn().mockResolvedValue('session-id'),
  rotateSession: vi.fn().mockResolvedValue({ newSessionId: 'new-session', userId: 'user-123' }),
  deleteSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('jose', () => ({
  jwtVerify: vi.fn().mockResolvedValue({
    payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti' },
  }),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  getCurrentScope: vi.fn().mockReturnValue({ setUser: vi.fn() }),
}));

const redisStore = new Map<string, string>();
vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue({
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockImplementation((key: string, value: string) => {
      redisStore.set(key, value);
      return Promise.resolve('OK');
    }),
    getdel: vi.fn().mockImplementation((key: string) => {
      const value = redisStore.get(key) ?? null;
      redisStore.delete(key);
      return Promise.resolve(value);
    }),
  }),
}));

/** Provider → public callback (parks) → POST /connect/complete as the signed-in user. */
async function runCallback(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }, url: string): Promise<Response> {
  const parked = await app.request(url);
  const location = parked.headers.get('location');
  const pending = parked.status === 302 && location ? new URL(location).searchParams.get('pending') : null;
  if (!pending) return parked;
  const res = await app.request('/v1/accounts/connect/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer fake-valid-token' },
    body: JSON.stringify({ pending }),
  });
  if (res.status !== 200) return res;
  const body = await res.json() as { location: string };
  return new Response(null, { status: 302, headers: { location: body.location } });
}
vi.mock('../../lib/redis.js', () => ({
  requireRedisUrl: () => 'redis://localhost:6379',
}));
// requireActive is tested separately — pass through in audit write-site tests
vi.mock('../../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock('../../lib/authAttempts.js', () => ({
  isBlocked: vi.fn().mockResolvedValue({ blocked: false, retryAfterMs: 0 }),
  recordFailedAttempt: vi.fn().mockResolvedValue(undefined),
  clearAttempts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/magicLinkAttempts.js', () => ({
  checkMagicLinkIpLimit: vi.fn().mockResolvedValue(true),
  checkMagicLinkEmailLimit: vi.fn().mockResolvedValue(true),
  checkVerifyIpLimit: vi.fn().mockResolvedValue(true),
}));

vi.mock('@calcloak/shared/email', () => ({
  sendEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

vi.mock('../../email/render.js', () => ({
  buildWelcomeEmail: vi.fn().mockReturnValue({ subject: 'Welcome', react: null }),
  buildMagicLinkEmail: vi.fn().mockReturnValue({ subject: 'Sign in', react: null }),
}));

vi.mock('../../auth/magicToken.js', () => ({
  createMagicToken: vi.fn().mockResolvedValue({ rawToken: 'raw-token-abc', nonce: 'nonce-hex', otp: '123456' }),
  consumeMagicToken: vi.fn().mockResolvedValue({ email: 'test@example.com', nonce: 'nonce-hex', otp: '123456', createdAt: Date.now() }),
  consumeMagicOtp: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../lib/clientIp.js', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getClientIpOrNull: vi.fn().mockReturnValue('127.0.0.1'),
}));

// ── Mocks for accounts write-site tests ──────────────────────────────────────

vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    generateAuthUrl: vi.fn().mockReturnValue('https://accounts.google.com/mock'),
    getToken: vi.fn().mockResolvedValue({
      tokens: {
        access_token: 'google-access-token',
        refresh_token: 'google-refresh-token',
        expiry_date: 9999999999000,
        id_token: 'mock-google-id-token',
      },
    }),
    setCredentials: vi.fn(),
    verifyIdToken: vi.fn().mockResolvedValue({
      getPayload: vi.fn().mockReturnValue({ sub: 'google-sub-123' }),
    }),
  })),
}));

vi.mock('googleapis', () => ({
  google: {
    calendar: vi.fn().mockReturnValue({
      calendarList: {
        list: vi.fn().mockResolvedValue({ data: { items: [], nextPageToken: undefined } }),
      },
    }),
    oauth2: vi.fn().mockReturnValue({
      userinfo: { get: vi.fn().mockResolvedValue({ data: { email: 'google@example.com' } }) },
    }),
  },
}));

vi.mock('@azure/msal-node', () => ({
  ConfidentialClientApplication: vi.fn().mockImplementation(() => ({
    getAuthCodeUrl: vi.fn().mockResolvedValue('https://login.microsoftonline.com/mock'),
    acquireTokenByCode: vi.fn().mockResolvedValue({
      accessToken: 'ms-access-token',
      expiresOn: new Date(Date.now() + 3600000),
      idTokenClaims: {
        preferred_username: 'ms@example.com',
        oid: 'ms-oid-abc',
        tid: 'ms-tid-xyz',
      },
    }),
    getTokenCache: vi.fn().mockReturnValue({ serialize: vi.fn().mockReturnValue('{}') }),
  })),
}));

vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
  timingSafeStringEq: vi.fn().mockReturnValue(true),
}));

vi.mock('@calcloak/engine/sync/queue', () => ({
  getSyncQueue: vi.fn().mockReturnValue({}),
  getWindowRefreshQueue: vi.fn().mockReturnValue({}),
  removeUserSync: vi.fn().mockResolvedValue(undefined),
  removeUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  getCleanupAccountQueue: vi.fn().mockReturnValue({}),
  enqueueCleanupAccount: vi.fn().mockResolvedValue(undefined),
  getCalendarRefreshQueue: vi.fn().mockReturnValue({}),
  enqueueCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  scheduleAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  removeAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  enqueueWebhookSubscribe: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    getSourceCalendarIdsForAccount: vi.fn().mockResolvedValue([]),
    finalizeUserDeletion: vi.fn().mockResolvedValue(true),
  }),
}));

vi.mock('@calcloak/engine/sync/webhooks', () => ({
  createSubscriptionsForAccount: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@calcloak/engine/providers/google', () => ({
  GoogleCalendarProvider: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('@calcloak/engine/providers/microsoft', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => ({})),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const VALID_JWT_SECRET = 'a'.repeat(32);
const USER_ID = 'user-123';

function makeMockDb(overrides: Record<string, unknown> = {}) {
  const sessionRow = {
    id: 'session-id',
    userId: USER_ID,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation(() => {
          // Return session row for sessions table queries (logout)
          return Promise.resolve([sessionRow]);
        }),
        // anyUserExists() in findOrCreateUser: a non-empty instance.
        limit: vi.fn().mockResolvedValue([{ id: USER_ID }]),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: USER_ID, createdAt: '2026-01-01T00:00:00.000Z' }]),
        }),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    transaction: vi.fn().mockImplementation((fn: (tx: {
      insert: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    }) => Promise<unknown>) => fn({
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) }),
      delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    })),
    ...overrides,
  };
}

function makeAuthApp(mockDb: ReturnType<typeof makeMockDb>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = new Hono<any>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  return app;
}

// ── Auth write-site tests ─────────────────────────────────────────────────────

describe('auth write sites', () => {
  let authRouter: Hono<never>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');

    // Re-import auditEvent mock so it's fresh
    auditEventMock.mockClear();

    const mod = await import('../../routes/auth.js');
    authRouter = mod.authRouter as never;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('emits magic_link_requested on POST /auth/magic-link', async () => {
    const mockDb = makeMockDb();
    const app = makeAuthApp(mockDb);
    app.route('/v1/auth', authRouter as never);
    app.onError(errorHandler);

    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });

    expect(res.status).toBe(200);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string }])[1]?.eventType === 'magic_link_requested',
    );
    expect(call).toBeDefined();
  });

  it('emits magic_link_verified on successful POST /auth/verify (token path)', async () => {
    const mockDb = makeMockDb();
    const app = makeAuthApp(mockDb);
    app.route('/v1/auth', authRouter as never);
    app.onError(errorHandler);

    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Cookie must match the nonce returned by consumeMagicToken mock
        'Cookie': 'ml_nonce=nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });

    expect(res.status).toBe(200);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string }])[1]?.eventType === 'magic_link_verified',
    );
    expect(call).toBeDefined();
  });

  it('emits logout event on logout', async () => {
    const mockDb = makeMockDb();
    const app = makeAuthApp(mockDb);
    app.route('/v1/auth', authRouter as never);
    app.onError(errorHandler);

    const res = await app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { Cookie: 'refresh_token=session-id' },
    });

    expect(res.status).toBe(204);
    await Promise.resolve();
    const logoutCall = auditEventMock.mock.calls.find(
      call => (call as unknown as [unknown, { eventType: string }])[1]?.eventType === 'logout',
    );
    expect(logoutCall).toBeDefined();
  });
});

// ── Accounts write-site tests ─────────────────────────────────────────────────

function makeOnConflictMock(returnVal: unknown[]) {
  const promise = Promise.resolve(returnVal);
  return Object.assign(promise, { returning: vi.fn().mockResolvedValue(returnVal) });
}

function makeAccountsDb() {
  const upsertedAccount = {
    id: 'account-ws-1',
    userId: 'user-123',
    provider: 'google',
    email: 'google@example.com',
    accessToken: 'encrypted:token',
    refreshToken: 'encrypted:refresh',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  };
  // tx mock: SELECT FOR UPDATE returns [] (new identity → INSERT path)
  const txMock = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          for: vi.fn().mockReturnValue(Promise.resolve([])),
        }),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([upsertedAccount]),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([upsertedAccount]),
        }),
      }),
    }),
  };
  const calendarChain = {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
  };
  // First select: user-status check in callback; subsequent: calendar lookup
  const userStatusChain = {
    from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ status: 'active' }]) }),
  };
  return {
    select: vi.fn().mockReturnValueOnce(userStatusChain).mockReturnValue(calendarChain),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue(makeOnConflictMock([upsertedAccount])),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
  };
}

describe('accounts write sites — oauth_connected (Google)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('GOOGLE_CLIENT_ID', 'google-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-client-secret');
    vi.stubEnv('API_BASE_URL', 'https://api.example.com');
    vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    auditEventMock.mockClear();
    // Override jwtVerify for oauth-state validation
    const jose = await import('jose');
    vi.mocked(jose.jwtVerify).mockResolvedValue({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti', iss: undefined, sub: undefined, aud: undefined, nbf: undefined, exp: undefined, iat: undefined },
      protectedHeader: { alg: 'HS256' },
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('emits oauth_connected with externalSystem=google on successful Google OAuth callback', async () => {
    const mockDb = makeAccountsDb();
    const { accountsRouter } = await import('../../routes/accounts.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    // Expect redirect (302) on success
    expect(res.status).toBe(302);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string; externalSystem?: string }])[1]?.eventType === 'oauth_connected'
        && (c as unknown as [unknown, { eventType: string; externalSystem?: string }])[1]?.externalSystem === 'google',
    );
    expect(call).toBeDefined();
  });
});

describe('accounts write sites — oauth_connected (Microsoft)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-client-secret');
    vi.stubEnv('API_BASE_URL', 'https://api.example.com');
    vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    auditEventMock.mockClear();
    // Override jwtVerify for oauth-state validation
    const jose = await import('jose');
    vi.mocked(jose.jwtVerify).mockResolvedValue({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti', iss: undefined, sub: undefined, aud: undefined, nbf: undefined, exp: undefined, iat: undefined },
      protectedHeader: { alg: 'HS256' },
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('emits oauth_connected with externalSystem=microsoft on successful Microsoft OAuth callback', async () => {
    const mockDb = makeAccountsDb();
    const { accountsRouter } = await import('../../routes/accounts.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string; externalSystem?: string }])[1]?.eventType === 'oauth_connected'
        && (c as unknown as [unknown, { eventType: string; externalSystem?: string }])[1]?.externalSystem === 'microsoft',
    );
    expect(call).toBeDefined();
  });
});

describe('accounts write sites — oauth_disconnected', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    auditEventMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('emits oauth_disconnected on DELETE /v1/accounts/:accountId', async () => {
    const accountRow = {
      id: 'account-ws-1',
      userId: 'user-123',
      provider: 'google',
      email: 'google@example.com',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    };

    const mockDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([accountRow]),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
      delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    };

    const { accountsRouter } = await import('../../routes/accounts.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);

    const res = await app.request('/v1/accounts/account-ws-1', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer fake-valid-token' },
    });

    expect(res.status).toBe(204);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string }])[1]?.eventType === 'oauth_disconnected',
    );
    expect(call).toBeDefined();
  });
});

describe('accounts write sites — oauth_disconnected via /cleanup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    auditEventMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('emits oauth_disconnected with provider and accountId on POST /v1/accounts/:accountId/cleanup', async () => {
    const mockDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: 'account-ws-2', userId: 'user-123', provider: 'microsoft' }]),
        }),
      }),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) }),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    };

    const { accountsRouter } = await import('../../routes/accounts.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);

    const res = await app.request('/v1/accounts/account-ws-2/cleanup', {
      method: 'POST',
      headers: { Authorization: 'Bearer fake-valid-token' },
    });

    expect(res.status).toBe(202);
    await Promise.resolve();
    const call = auditEventMock.mock.calls.find(
      c => (c as unknown as [unknown, { eventType: string }])[1]?.eventType === 'oauth_disconnected',
    ) as unknown as [unknown, { userId: string; externalSystem: string; metadata: Record<string, unknown> }] | undefined;
    expect(call).toBeDefined();
    expect(call![1]).toMatchObject({ userId: 'user-123', externalSystem: 'microsoft', metadata: { accountId: 'account-ws-2' } });
  });

  it('does not audit when the account is not found', async () => {
    const mockDb = {
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }),
    };

    const { accountsRouter } = await import('../../routes/accounts.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/accounts', accountsRouter);

    const res = await app.request('/v1/accounts/missing/cleanup', {
      method: 'POST',
      headers: { Authorization: 'Bearer fake-valid-token' },
    });

    expect(res.status).toBe(404);
    expect(auditEventMock).not.toHaveBeenCalled();
  });
});

// ── Users write-site tests ────────────────────────────────────────────────────

describe('users write sites', () => {
  let usersRouter: Hono<never>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    auditEventMock.mockClear();

    const mod = await import('../../routes/users.js');
    usersRouter = mod.usersRouter as never;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // status flips active → deleting on the first DELETE, so a retry sees 'deleting'.
  function makeDeletionDb(initialStatus: string) {
    let status = initialStatus;
    return makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => Promise.resolve([{ status, id: 'acc-1' }])),
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({}) }),
        }),
      }),
      transaction: vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn({
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(() => {
              const transitioned = status === 'active';
              status = 'deleting';
              return { returning: vi.fn().mockResolvedValue(transitioned ? [{ id: USER_ID }] : []), then: (r: (v: unknown) => void) => r(undefined) };
            }),
          }),
        }),
        delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      })),
    });
  }

  it('emits user_deleted once, and not again on a retried DELETE /v1/users/me', async () => {
    const mockDb = makeDeletionDb('active');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/users', usersRouter as never);
    app.onError(errorHandler);

    const first = await app.request('/v1/users/me', { method: 'DELETE', headers: { Authorization: 'Bearer fake-valid-token' } });
    const retry = await app.request('/v1/users/me', { method: 'DELETE', headers: { Authorization: 'Bearer fake-valid-token' } });

    expect(first.status).toBe(202);
    expect(retry.status).toBe(202);
    await Promise.resolve();
    const deleteCalls = auditEventMock.mock.calls.filter(
      call => (call as unknown as [unknown, { eventType: string }])[1]?.eventType === 'user_deleted',
    );
    expect(deleteCalls).toHaveLength(1);
    expect((deleteCalls[0] as unknown as [unknown, { userId: string | null; metadata: Record<string, unknown> }])[1]).toMatchObject({ userId: null, metadata: { deletedUserId: USER_ID } });
  });

  it('emits user_deleted on DELETE /v1/users/me', async () => {
    const mockDb = makeDeletionDb('active');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/users', usersRouter as never);
    app.onError(errorHandler);

    const token = await (await import('../../auth/jwt.js')).signAccessToken(USER_ID, 'user');

    const res = await app.request('/v1/users/me', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(202);
    await Promise.resolve();
    const deleteCall = auditEventMock.mock.calls.find(
      call => (call as unknown as [unknown, { eventType: string }])[1]?.eventType === 'user_deleted',
    );
    expect(deleteCall).toBeDefined();
  });
});
