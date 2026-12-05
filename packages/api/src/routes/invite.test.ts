import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { inviteRouter as InviteRouter } from './invite.js';
import { errorHandler } from '../middleware/errorHandler.js';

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

vi.mock('../lib/clientIp.js', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getClientIpOrNull: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../lib/audit.js', () => ({
  auditEvent: vi.fn().mockResolvedValue(undefined),
  AuditEventType: {
    INVITE_REDEEMED: 'invite_redeemed',
    MAGIC_LINK_REQUESTED: 'magic_link_requested',
    MAGIC_LINK_VERIFIED: 'magic_link_verified',
    LOGIN_FAILED: 'login_failed',
    LOGOUT: 'logout',
    USER_DELETED: 'user_deleted',
    USER_DATA_EXPORTED: 'user_data_exported',
    OAUTH_CONNECTED: 'oauth_connected',
    OAUTH_DISCONNECTED: 'oauth_disconnected',
    ACCOUNT_REFRESHED: 'account_refreshed',
    ADMIN_USER_VIEWED: 'admin_user_viewed',
    ADMIN_USERS_LISTED: 'admin_users_listed',
  },
}));

// Rate limit mock — default: allowed
const mockCheckRedisRateLimit = vi.fn().mockResolvedValue(true);

vi.mock('../middleware/rateLimit.js', () => ({
  checkRedisRateLimit: (...args: unknown[]): unknown => mockCheckRedisRateLimit(...args),
  createRateLimiter: vi.fn(),
}));

const mockRedis = {
  del: vi.fn().mockResolvedValue(1),
};

vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedis),
}));

vi.mock('../lib/redis.js', () => ({
  requireRedisUrl: () => 'redis://localhost:6379',
}));

// JWT mock — any Bearer token passes
vi.mock('../auth/jwt.js', () => ({
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt'),
  TOKEN_ISSUER: 'calcloak-api',
}));

// ── Test fixtures ─────────────────────────────────────────────────────────────

const VALID_INVITE_CODE = {
  id: 'code-id-1',
  code: 'VALIDCODE',
  maxUses: 5,
  currentUses: 2,
  expiresAt: null, // no expiry
};

const PAST_DATE = new Date(Date.now() - 1000).toISOString();

function makeMockDb(overrides: Record<string, unknown> = {}) {
  // Default select chain: returns pending user for user check, then a valid invite code
  let selectCallCount = 0;
  const selectFn = vi.fn().mockImplementation(() => {
    selectCallCount++;
    // 1st select: user status check → pending_invite user
    // 2nd select: pre-check invite code → valid code
    // 3rd select (in tx): FOR UPDATE → valid code
    const callNum = selectCallCount;
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation(() => {
          if (callNum === 1) {
            return Promise.resolve([{ status: 'pending_invite' }]);
          }
          // invite code check
          return Promise.resolve([VALID_INVITE_CODE]);
        }),
        for: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([VALID_INVITE_CODE]),
        }),
      }),
    };
  });

  const updateFn = vi.fn().mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
  });

  // Route uses: tx.select().from().where().for('update') — chain must match
  const txMock = {
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          for: vi.fn().mockResolvedValue([VALID_INVITE_CODE]),
        }),
      }),
    })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    })),
  };

  return {
    select: selectFn,
    update: updateFn,
    insert: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    _txMock: txMock,
    _selectCallCount: () => selectCallCount,
    ...overrides,
  };
}

let inviteRouter: typeof InviteRouter;

function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  const app = new Hono<{ Variables: { db: typeof mockDb } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/invite', inviteRouter);
  app.onError(errorHandler);
  return app;
}

function makeRequest(code: string) {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer test-token',
    },
    body: JSON.stringify({ code }),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('POST /v1/invite/redeem', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockCheckRedisRateLimit.mockResolvedValue(true);
    mockRedis.del.mockResolvedValue(1);
    ({ inviteRouter } = await import('./invite.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 and activates user on valid invite code', async () => {
    const mockDb = makeMockDb();
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('validcode'));
    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Account activated');

    // Verify the transaction ran
    expect(mockDb.transaction).toHaveBeenCalledOnce();
    // Verify invite uses were incremented
    expect(mockDb._txMock.update).toHaveBeenCalledTimes(2);
    // Verify redis del called to clear attempt counter
    expect(mockRedis.del).toHaveBeenCalledWith(expect.stringContaining('ml:rl:invite:'));
  });

  it('normalizes invite code to uppercase before lookup', async () => {
    // Track what value is passed to the transaction's FOR UPDATE WHERE clause
    let whereArgCaptured: unknown = null;
    const txMockCapture = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((arg: unknown) => {
            whereArgCaptured = arg;
            return { for: vi.fn().mockResolvedValue([VALID_INVITE_CODE]) };
          }),
        }),
      })),
      update: vi.fn().mockImplementation(() => ({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      })),
    };
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txMockCapture) => Promise<unknown>) => fn(txMockCapture)),
    });
    const app = makeApp(mockDb);

    await app.request('/v1/invite/redeem', makeRequest('validcode'));

    // Transaction ran
    expect(mockDb.transaction).toHaveBeenCalledOnce();
    // The WHERE arg is a Drizzle SQL expression — inspect queryChunks for the normalized code
    // eq(inviteCodes.code, 'VALIDCODE') stores the value in a nested queryChunk
    const chunks = (whereArgCaptured as { queryChunks?: unknown[] })?.queryChunks ?? [];
    const containsCode = chunks.some(
      chunk => (chunk as { value?: unknown })?.value === 'VALIDCODE',
    );
    expect(containsCode).toBe(true);
  });

  it('returns 422 INVALID_INVITE_CODE for an unknown code', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((_arg: unknown) => {
            // 1st call returns pending user, 2nd call returns no invite code
            const callOrder = (mockDb.select).mock.calls.length;
            if (callOrder === 1) return Promise.resolve([{ status: 'pending_invite' }]);
            return Promise.resolve([]); // unknown code
          }),
          for: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        }),
      })),
    });
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('BADCODE'));
    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_INVITE_CODE');
    // No transaction should have run
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('returns 422 INVALID_INVITE_CODE for an expired code', async () => {
    const EXPIRED_CODE = { ...VALID_INVITE_CODE, expiresAt: PAST_DATE };
    let calls = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            calls++;
            if (calls === 1) return Promise.resolve([{ status: 'pending_invite' }]);
            return Promise.resolve([EXPIRED_CODE]);
          }),
          for: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        }),
      })),
    });
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('EXPIREDCODE'));
    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_INVITE_CODE');
  });

  it('returns 422 INVALID_INVITE_CODE for an exhausted code (currentUses >= maxUses)', async () => {
    const EXHAUSTED_CODE = { ...VALID_INVITE_CODE, currentUses: 5, maxUses: 5 };
    let calls = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            calls++;
            if (calls === 1) return Promise.resolve([{ status: 'pending_invite' }]);
            return Promise.resolve([EXHAUSTED_CODE]);
          }),
          for: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        }),
      })),
    });
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('EXHAUSTED'));
    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_INVITE_CODE');
  });

  it('returns 200 idempotently when user is already active (no DB write)', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ status: 'active' }]),
        }),
      })),
    });
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('ANYCODE'));
    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Already active');
    // No transaction — already active means no work needed
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('returns 429 when rate limit exceeded (6th attempt)', async () => {
    mockCheckRedisRateLimit.mockResolvedValue(false);

    const mockDb = makeMockDb();
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('ANYCODE'));
    expect(res.status).toBe(429);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
    // No DB queries should run after rate limit hit
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('returns 422 when transaction finds code exhausted under lock (concurrent race)', async () => {
    // Pre-check passes (1 remaining use), but lock finds 0 remaining
    const CODE_LAST_USE = { ...VALID_INVITE_CODE, currentUses: 4, maxUses: 5 };
    const CODE_EXHAUSTED_UNDER_LOCK = { ...VALID_INVITE_CODE, currentUses: 5, maxUses: 5 };
    let calls = 0;
    // Route uses: tx.select().from().where().for('update') — chain must match
    const txMock = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockResolvedValue([CODE_EXHAUSTED_UNDER_LOCK]),
          }),
        }),
      })),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      }),
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            calls++;
            if (calls === 1) return Promise.resolve([{ status: 'pending_invite' }]);
            return Promise.resolve([CODE_LAST_USE]); // pre-check: 1 remaining
          }),
          for: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([CODE_EXHAUSTED_UNDER_LOCK]) }),
        }),
      })),
      transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    });
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', makeRequest('LASTUSE'));
    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_INVITE_CODE');
  });

  it('returns 401 when Authorization header is missing', async () => {
    const mockDb = makeMockDb();
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'TESTCODE' }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 400 when code is missing from body', async () => {
    const mockDb = makeMockDb();
    const app = makeApp(mockDb);

    const res = await app.request('/v1/invite/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-token' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});
