import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as NodeCrypto from 'node:crypto';

import type { authRouter as AuthRouter } from './auth.js';
import { errorHandler } from '../middleware/errorHandler.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('@calcloak/shared/email', () => ({
  sendEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

vi.mock('../email/templates/WelcomeEmail.js', () => ({
  default: vi.fn().mockReturnValue(null),
}));

vi.mock('../email/templates/MagicLinkEmail.js', () => ({
  default: vi.fn().mockReturnValue(null),
}));

vi.mock('../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
  TOKEN_ISSUER: 'calcloak-api',
}));

vi.mock('../auth/sessions.js', () => ({
  createSession: vi.fn().mockResolvedValue('session-id-abc'),
  rotateSession: vi.fn().mockResolvedValue({ newSessionId: 'new-session-id', userId: 'user-123' }),
  deleteSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  getCurrentScope: vi.fn().mockReturnValue({ setUser: vi.fn() }),
}));

vi.mock('../lib/clientIp.js', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getClientIpOrNull: vi.fn().mockReturnValue('127.0.0.1'),
}));

// Mutable Redis mock — individual tests can override per-call
const mockRedis = {
  set: vi.fn().mockResolvedValue('OK'),
  get: vi.fn().mockResolvedValue(null),
  del: vi.fn().mockResolvedValue(1),
  eval: vi.fn().mockResolvedValue(null),
};

vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedis),
}));

vi.mock('../lib/redis.js', () => ({
  requireRedisUrl: () => 'redis://localhost:6379',
}));

// Rate-limit mocks — default: all allowed; individual tests override for 429 coverage
const mockCheckMagicLinkIpLimit = vi.fn().mockResolvedValue(true);
const mockCheckMagicLinkEmailLimit = vi.fn().mockResolvedValue(true);
const mockCheckVerifyIpLimit = vi.fn().mockResolvedValue(true);

vi.mock('../lib/magicLinkAttempts.js', () => ({
  checkMagicLinkIpLimit: (...args: unknown[]): unknown => mockCheckMagicLinkIpLimit(...args),
  checkMagicLinkEmailLimit: (...args: unknown[]): unknown => mockCheckMagicLinkEmailLimit(...args),
  checkVerifyIpLimit: (...args: unknown[]): unknown => mockCheckVerifyIpLimit(...args),
}));

// authAttempts mocks — default: not blocked; tests override per scenario
const mockIsBlocked = vi.fn().mockResolvedValue({ blocked: false, retryAfterMs: 0 });
const mockRecordFailedAttempt = vi.fn().mockResolvedValue({ blocked: false, retryAfterMs: 0 });
const mockClearAttempts = vi.fn().mockResolvedValue(undefined);

vi.mock('../lib/authAttempts.js', () => ({
  isBlocked: (...args: unknown[]): unknown => mockIsBlocked(...args),
  recordFailedAttempt: (...args: unknown[]): unknown => mockRecordFailedAttempt(...args),
  clearAttempts: (...args: unknown[]): unknown => mockClearAttempts(...args),
}));

// Token mock — default: valid token with matching nonce
const mockConsumeToken = vi.fn().mockResolvedValue({
  email: 'test@example.com',
  nonce: 'test-nonce-hex',
  otp: '123456',
  createdAt: Date.now(),
});
const mockConsumeOtp = vi.fn().mockResolvedValue({
  email: 'test@example.com',
  nonce: 'test-nonce-hex',
  otp: '123456',
  createdAt: Date.now(),
});
const mockCreateToken = vi.fn().mockResolvedValue({
  rawToken: 'raw-token-abc',
  nonce: 'test-nonce-hex',
  otp: '123456',
});

vi.mock('../auth/magicToken.js', () => ({
  createMagicToken: (...args: unknown[]): unknown => mockCreateToken(...args),
  consumeMagicToken: (...args: unknown[]): unknown => mockConsumeToken(...args),
  consumeMagicOtp: (...args: unknown[]): unknown => mockConsumeOtp(...args),
}));

// Disposable-email mock — default: not disposable; override per-test
const mockIsDisposableEmail = vi.fn().mockReturnValue(false);
vi.mock('../lib/disposableEmail.js', () => ({
  isDisposableEmail: (...args: unknown[]): unknown => mockIsDisposableEmail(...args),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);

let authRouter: typeof AuthRouter;

// Existing user row returned by the upsert .returning() call.
// createdAt is a PAST timestamp so findOrCreateUser knows this is not a fresh insert.
const EXISTING_USER_ROW = {
  id: 'user-123',
  email: 'test@example.com',
  displayName: 'Test User',
  passwordHash: null as string | null,
  status: 'active',
  emailVerified: false,
  role: 'user',
  locale: null as string | null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeMockDb(overrides: Record<string, unknown> = {}) {
  // Mock chain for the upsert in findOrCreateUser:
  // db.insert().values().onConflictDoUpdate().returning() → [{ id, role, status }]
  // row.id differs from the locally-generated UUID, signalling the onConflictDoUpdate path.
  const returning = vi.fn().mockResolvedValue([{ id: EXISTING_USER_ROW.id, role: EXISTING_USER_ROW.role, status: EXISTING_USER_ROW.status }]);
  const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
  const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
  const insert = vi.fn().mockReturnValue({ values });

  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([EXISTING_USER_ROW]),
        // anyUserExists() in findOrCreateUser: a non-empty instance by default.
        limit: vi.fn().mockResolvedValue([{ id: EXISTING_USER_ROW.id }]),
      }),
    }),
    insert,
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    transaction: vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn({})),
    ...overrides,
  };
}

function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  const app = new Hono<{ Variables: { db: typeof mockDb } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/auth', authRouter);
  app.onError(errorHandler);
  return app;
}

// ── GET /v1/auth/config ────────────────────────────────────────────────────────

describe('GET /v1/auth/config', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns { inviteOnly: true } when INVITE_ONLY_REGISTRATION is not set (gate on by default)', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', undefined as unknown as string);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/config');
    expect(res.status).toBe(200);
    const body = await res.json() as { inviteOnly: boolean };
    expect(body.inviteOnly).toBe(true);
  });

  it('returns { inviteOnly: false } when INVITE_ONLY_REGISTRATION is "false"', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'false');
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/config');
    const body = await res.json() as { inviteOnly: boolean };
    expect(body.inviteOnly).toBe(false);
  });

  it('returns { inviteOnly: true } when INVITE_ONLY_REGISTRATION is "true"', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'true');
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/config');
    expect(res.status).toBe(200);
    const body = await res.json() as { inviteOnly: boolean };
    expect(body.inviteOnly).toBe(true);
  });

  it('sets Cache-Control: private, max-age=300', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/config');
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
  });
});

// ── POST /v1/auth/magic-link ───────────────────────────────────────────────────

describe('POST /v1/auth/magic-link', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
    ({ authRouter } = await import('./auth.js'));
    mockCheckMagicLinkIpLimit.mockResolvedValue(true);
    mockCheckMagicLinkEmailLimit.mockResolvedValue(true);
    mockCreateToken.mockResolvedValue({ rawToken: 'raw-token-abc', nonce: 'test-nonce-hex', otp: '123456' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('returns 200 with uniform message for known email', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Check your email for a sign-in link.');
  });

  it('returns 200 with same body for unknown email (enumeration-safe)', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.com' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Check your email for a sign-in link.');
  });

  it('returns 400 for malformed email', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 429 when per-IP limit is exceeded', async () => {
    mockCheckMagicLinkIpLimit.mockResolvedValueOnce(false);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(res.status).toBe(429);
  });

  it('returns 429 when per-email limit is exceeded', async () => {
    mockCheckMagicLinkEmailLimit.mockResolvedValueOnce(false);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(res.status).toBe(429);
  });

  it('sets ml_nonce cookie on 200 response', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('ml_nonce=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie.toLowerCase()).toContain('samesite=lax');
  });

  it('calls createMagicToken for known email', async () => {
    const app = makeApp(makeMockDb());
    await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(mockCreateToken).toHaveBeenCalledWith(expect.anything(), 'test@example.com');
  });

  it('calls createMagicToken for unknown email (constant work — enumeration safe)', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = makeApp(mockDb);
    await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com' }),
    });
    // createMagicToken must be called even for unknown emails
    expect(mockCreateToken).toHaveBeenCalledWith(expect.anything(), 'nobody@example.com');
  });

  it('returns 200 for a disposable domain without creating token or sending email (uniform response)', async () => {
    // Design choice: silently skip — return the same 200 to preserve enumeration-safety
    mockIsDisposableEmail.mockReturnValueOnce(true);
    const { sendEmail } = await import('@calcloak/shared/email');
    const app = makeApp(makeMockDb());

    const res = await app.request('/v1/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@mailinator.com' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Check your email for a sign-in link.');
    // No token created, no email sent
    expect(mockCreateToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

// ── POST /v1/auth/verify — token path ─────────────────────────────────────────

describe('POST /v1/auth/verify — token path', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    mockCheckVerifyIpLimit.mockResolvedValue(true);
    mockConsumeToken.mockResolvedValue({
      email: 'test@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('returns 200 + accessToken + refresh cookie on valid token + matching nonce', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { accessToken: string };
    expect(typeof body.accessToken).toBe('string');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('refresh_token=');
    expect(cookie).toContain('HttpOnly');
  });

  it('refuses a session (403, no refresh cookie) while the account is being deleted', async () => {
    const mockDb = makeMockDb();
    const returning = vi.fn().mockResolvedValue([{ id: EXISTING_USER_ROW.id, role: 'user', status: 'deleting' }]);
    mockDb.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockReturnValue({ returning }) }) });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie') ?? '').not.toContain('refresh_token=');
  });

  it('clears ml_nonce cookie on successful verify', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    const cookies = res.headers.get('set-cookie') ?? '';
    // ml_nonce must be cleared (Max-Age=0 or empty value)
    expect(cookies).toMatch(/ml_nonce=;|ml_nonce=.*Max-Age=0/i);
  });

  it('returns 400 when token is valid but nonce does not match (wrong browser)', async () => {
    // The nonce-aware Lua script returns null on mismatch; simulate with mock returning null.
    mockConsumeToken.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=wrong-nonce',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('returns 400 when nonce cookie is missing', async () => {
    // Missing nonce → consumeMagicToken receives empty string → Lua returns sentinel → null
    mockConsumeToken.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when token is already consumed (consumeMagicToken returns null)', async () => {
    mockConsumeToken.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'already-used-token' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('returns 400 for unknown/expired token', async () => {
    mockConsumeToken.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'expired-token' }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 429 when verify IP limit is exceeded', async () => {
    mockCheckVerifyIpLimit.mockResolvedValueOnce(false);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(429);
  });

  it('creates a new user with emailVerified=true and passwordHash=null for unknown email', async () => {
    mockConsumeToken.mockResolvedValueOnce({
      email: 'newuser@example.com',
      nonce: 'test-nonce-hex',
      otp: '999999',
      createdAt: Date.now(),
    });
    // Simulate a fresh insert: returning() gives a row with createdAt === now (set by the route)
    const nowIsh = new Date().toISOString();
    const returning = vi.fn().mockResolvedValue([{ id: 'new-user-id', createdAt: nowIsh }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    expect(insert).toHaveBeenCalled();
    type InsertedUser = { emailVerified: boolean; passwordHash: null };
    const rawCalls = values.mock.calls as unknown as InsertedUser[][];
    const insertedRow = rawCalls[0]?.[0];
    expect(insertedRow?.emailVerified).toBe(true);
    expect(insertedRow?.passwordHash).toBeNull();
  });

  it('creates new user with status=pending_invite when INVITE_ONLY_REGISTRATION=true', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'true');
    mockConsumeToken.mockResolvedValueOnce({
      email: 'newuser@example.com',
      nonce: 'test-nonce-hex',
      otp: '999999',
      createdAt: Date.now(),
    });
    const nowIsh = new Date().toISOString();
    const returning = vi.fn().mockResolvedValue([{ id: 'new-user-id', createdAt: nowIsh }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    const rawCalls2 = values.mock.calls as unknown as { status: string }[][];
    const insertedRow = rawCalls2[0]?.[0];
    expect(insertedRow?.status).toBe('pending_invite');
  });

  it('creates new user with status=pending_invite when INVITE_ONLY_REGISTRATION is not set', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', undefined as unknown as string);
    mockConsumeToken.mockResolvedValueOnce({
      email: 'newuser@example.com',
      nonce: 'test-nonce-hex',
      otp: '999999',
      createdAt: Date.now(),
    });
    const returning = vi.fn().mockResolvedValue([{ id: 'new-user-id', role: 'user', status: 'pending_invite' }]);
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockReturnValue({ returning }) });
    const app = makeApp(makeMockDb({ insert: vi.fn().mockReturnValue({ values }) }));
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': 'ml_nonce=test-nonce-hex' },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    const inserted = (values.mock.calls as unknown as { status: string; role: string }[][])[0]?.[0];
    expect(inserted?.status).toBe('pending_invite');
    expect(inserted?.role).toBe('user');
  });

  it('makes the first account on an empty instance an active admin, inside a locked transaction', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', undefined as unknown as string);
    mockConsumeToken.mockResolvedValueOnce({
      email: 'first@example.com',
      nonce: 'test-nonce-hex',
      otp: '999999',
      createdAt: Date.now(),
    });
    const returning = vi.fn().mockResolvedValue([{ id: 'first-user-id', role: 'admin', status: 'active' }]);
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockReturnValue({ returning }) });
    const insert = vi.fn().mockReturnValue({ values });
    const emptySelect = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
        limit: vi.fn().mockResolvedValue([]),
      }),
    });
    const execute = vi.fn().mockResolvedValue(undefined);
    const transaction = vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) =>
      fn({ execute, select: emptySelect, insert }));
    const app = makeApp(makeMockDb({ select: emptySelect, insert, transaction }));
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': 'ml_nonce=test-nonce-hex' },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    const inserted = (values.mock.calls as unknown as { status: string; role: string }[][])[0]?.[0];
    expect(inserted?.role).toBe('admin');
    expect(inserted?.status).toBe('active');
  });

  it('creates new user with status=active when INVITE_ONLY_REGISTRATION=false', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'false');
    mockConsumeToken.mockResolvedValueOnce({
      email: 'newuser@example.com',
      nonce: 'test-nonce-hex',
      otp: '999999',
      createdAt: Date.now(),
    });
    const nowIsh = new Date().toISOString();
    const returning = vi.fn().mockResolvedValue([{ id: 'new-user-id', createdAt: nowIsh }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const app = makeApp(mockDb);
    await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    const rawCalls3 = values.mock.calls as unknown as { status: string }[][];
    const insertedRow2 = rawCalls3[0]?.[0];
    expect(insertedRow2?.status).toBe('active');
  });

  it('does NOT send welcome email to a new pending_invite user', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'true');
    mockConsumeToken.mockResolvedValueOnce({
      email: 'gated@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
    const newUserId = 'fixed-pending-uuid';
    // Make node:crypto return a predictable UUID so row.id === userId inside findOrCreateUser
    vi.doMock('node:crypto', async () => {
      const actual = await vi.importActual<typeof NodeCrypto>('node:crypto');
      return { ...actual, randomUUID: () => newUserId };
    });
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    const { sendEmail } = await import('@calcloak/shared/email');
    const returning = vi.fn().mockResolvedValue([{ id: newUserId, role: 'user', status: 'pending_invite' }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    // Welcome email must NOT be sent for pending_invite users
    expect(sendEmail).not.toHaveBeenCalled();
    vi.doUnmock('node:crypto');
  });

  it('sends welcome email to a new active user', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'false');
    mockConsumeToken.mockResolvedValueOnce({
      email: 'newactive@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
    const newUserId = 'fixed-active-uuid';
    vi.doMock('node:crypto', async () => {
      const actual = await vi.importActual<typeof NodeCrypto>('node:crypto');
      return { ...actual, randomUUID: () => newUserId };
    });
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    const { sendEmail } = await import('@calcloak/shared/email');
    const returning = vi.fn().mockResolvedValue([{ id: newUserId, role: 'user', status: 'active' }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'newactive@example.com' }),
    );
    vi.doUnmock('node:crypto');
  });

  it('does NOT send welcome email when an existing active user signs in again (onConflictDoUpdate path)', async () => {
    // The default makeMockDb returning() resolves with id='user-123', which never equals
    // the locally-generated UUID inside findOrCreateUser — so wasInserted is false and
    // the welcome-email guard must not fire even though status='active'.
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'false');
    mockConsumeToken.mockResolvedValueOnce({
      email: 'existing@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    const { sendEmail } = await import('@calcloak/shared/email');
    // Default mock: returning() yields { id: 'user-123', role: 'user', status: 'active' }
    // 'user-123' will never match the freshly-generated UUID — conflict path.
    const mockDb = makeMockDb();
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sets emailVerified=true on existing user via upsert (onConflictDoUpdate)', async () => {
    const mockDb = makeMockDb(); // returns existing user row from returning()
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    // insert+onConflictDoUpdate must have been called (atomic upsert, not separate SELECT+UPDATE)
    expect(mockDb.insert).toHaveBeenCalled();
  });

  it('signAccessToken is called with the user role from the DB row (admin role propagates)', async () => {
    // Arrange: upsert returning() yields role:'admin' — guards against first-user admin promotion regressions.
    // If verify reverted to signAccessToken(userId, 'user'), this assertion fails.
    const adminUserId = 'admin-user-id';
    const returning = vi.fn().mockResolvedValue([{ id: adminUserId, role: 'admin' }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const { signAccessToken } = await import('../auth/jwt.js');

    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    expect(res.status).toBe(200);
    // Must have been called with the actual role from the DB row
    expect(vi.mocked(signAccessToken)).toHaveBeenCalledWith(adminUserId, 'admin');
  });

  it('OTP path: signAccessToken is called with admin role when DB row has role:admin', async () => {
    // Same guard on the OTP code path.
    const adminUserId = 'admin-otp-id';
    const returning = vi.fn().mockResolvedValue([{ id: adminUserId, role: 'admin' }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const mockDb = makeMockDb({ insert });
    const { signAccessToken } = await import('../auth/jwt.js');

    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(200);
    expect(vi.mocked(signAccessToken)).toHaveBeenCalledWith(adminUserId, 'admin');
  });

  // Security: no GET /auth/verify endpoint
  it('GET /auth/verify does not exist — token is not consumed on GET', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify?token=raw-token-abc', {
      method: 'GET',
    });
    // Should return 405 Method Not Allowed or 404 — not 200
    expect(res.status).not.toBe(200);
    // consumeMagicToken must NOT have been called
    expect(mockConsumeToken).not.toHaveBeenCalled();
  });
});

// ── POST /v1/auth/verify — OTP path ───────────────────────────────────────────

describe('POST /v1/auth/verify — OTP path', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    mockCheckVerifyIpLimit.mockResolvedValue(true);
    mockIsBlocked.mockResolvedValue({ blocked: false, retryAfterMs: 0 });
    mockConsumeOtp.mockResolvedValue({
      email: 'test@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('returns 200 on valid email + correct OTP (no nonce check)', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No ml_nonce cookie — OTP path does not require it
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { accessToken: string };
    expect(typeof body.accessToken).toBe('string');
  });

  it('returns 400 on wrong OTP (consumeMagicOtp returns null)', async () => {
    mockConsumeOtp.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '000000' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('records a failed verify attempt on wrong OTP (email-keyed counter)', async () => {
    mockConsumeOtp.mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '000000' }),
    });
    // recordFailedAttempt is called with the email (not IP) — email-keyed brute-force counter
    expect(mockRecordFailedAttempt).toHaveBeenCalledWith(expect.anything(), 'test@example.com');
  });

  it('clears the brute-force counter on successful OTP verify', async () => {
    const app = makeApp(makeMockDb());
    await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(mockClearAttempts).toHaveBeenCalledWith(expect.anything(), 'test@example.com');
  });

  it('returns 429 when OTP brute-force lockout is active', async () => {
    mockIsBlocked.mockResolvedValueOnce({ blocked: true, retryAfterMs: 30000 });
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(429);
    // consumeMagicOtp must NOT be called while locked out
    expect(mockConsumeOtp).not.toHaveBeenCalled();
  });

  it('returns 429 when verify IP limit is exceeded', async () => {
    mockCheckVerifyIpLimit.mockResolvedValueOnce(false);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(429);
    // consumeMagicOtp must NOT be called before the rate check
    expect(mockConsumeOtp).not.toHaveBeenCalled();
  });

  it('returns 400 when neither token nor email+code is supplied', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when both token and email+code are supplied', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'raw-token-abc', email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(400);
  });

  it('OTP path does not check ml_nonce cookie (cross-device escape hatch)', async () => {
    // Even with a wrong/missing nonce cookie, the OTP path must succeed
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=completely-wrong-nonce',
      },
      body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
    });
    expect(res.status).toBe(200);
  });
});

// ── POST /v1/auth/verify — single-use enforcement ─────────────────────────────

describe('POST /v1/auth/verify — single-use enforcement', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
    mockCheckVerifyIpLimit.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('second verify with same token returns 400 (single-use)', async () => {
    // First call: returns a valid record; second call: token already consumed → null
    mockConsumeToken
      .mockResolvedValueOnce({ email: 'test@example.com', nonce: 'test-nonce-hex', otp: '123456', createdAt: Date.now() })
      .mockResolvedValueOnce(null);

    const app = makeApp(makeMockDb());

    const first = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': 'ml_nonce=test-nonce-hex' },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    const second = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': 'ml_nonce=test-nonce-hex' },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
  });
});

// ── POST /v1/auth/refresh ──────────────────────────────────────────────────────

describe('POST /v1/auth/refresh', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rotates session and returns new JWT with new cookie', async () => {
    const mockDb = makeMockDb();
    const app = makeApp(mockDb);

    const res = await app.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { Cookie: 'refresh_token=old-session-id' },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { accessToken: string };
    expect(typeof body.accessToken).toBe('string');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('refresh_token=');
    expect(cookie).toContain('HttpOnly');
  });

  it('returns 401 if refresh_token cookie is missing', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/refresh', { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('returns 401 if session is not found or expired', async () => {
    const { rotateSession } = await import('../auth/sessions.js');
    vi.mocked(rotateSession).mockResolvedValueOnce(null);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { Cookie: 'refresh_token=expired-session' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 if user record is missing after rotateSession', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = makeApp(mockDb);
    const res = await app.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { Cookie: 'refresh_token=old-session-id' },
    });
    expect(res.status).toBe(401);
  });
});

// ── POST /v1/auth/logout ───────────────────────────────────────────────────────

describe('POST /v1/auth/logout', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('deletes session, clears cookie, returns 204', async () => {
    const { deleteSession } = await import('../auth/sessions.js');
    vi.mocked(deleteSession).mockResolvedValueOnce(undefined);
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { Cookie: 'refresh_token=session-to-delete' },
    });
    expect(res.status).toBe(204);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('Max-Age=0');
  });

  it('returns 204 even if no refresh_token cookie is present', async () => {
    const app = makeApp(makeMockDb());
    const res = await app.request('/v1/auth/logout', { method: 'POST' });
    expect(res.status).toBe(204);
  });
});

// ── Security: removed password endpoints no longer exist ──────────────────────

describe('security — removed password endpoints return 404', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    ({ authRouter } = await import('./auth.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const removedEndpoints = [
    ['POST', '/v1/auth/register'],
    ['POST', '/v1/auth/login'],
    ['POST', '/v1/auth/forgot-password'],
    ['POST', '/v1/auth/reset-password'],
    ['POST', '/v1/auth/change-password'],
  ] as const;

  for (const [method, path] of removedEndpoints) {
    it(`${method} ${path} returns 404 (removed)`, async () => {
      const app = makeApp(makeMockDb());
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
    });
  }
});

// ── refresh_token cookie attributes ───────────────────────────────────────────

describe('refresh_token cookie attributes — SameSite / Secure', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function verifyAndGetCookie(nodeEnv: string | undefined): Promise<string> {
    vi.resetModules();
    if (nodeEnv !== undefined) {
      vi.stubEnv('NODE_ENV', nodeEnv);
    }
    else {
      vi.stubEnv('NODE_ENV', undefined as unknown as string);
    }
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockConsumeToken.mockResolvedValue({
      email: 'test@example.com',
      nonce: 'test-nonce-hex',
      otp: '123456',
      createdAt: Date.now(),
    });
    mockCheckVerifyIpLimit.mockResolvedValue(true);
    const { authRouter: freshRouter } = await import('./auth.js');
    const mockDb = makeMockDb();
    const app = new Hono<{ Variables: { db: typeof mockDb } }>();
    app.use('*', async (c, next) => {
      c.set('db', mockDb as never);
      await next();
    });
    app.route('/v1/auth', freshRouter);
    const res = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'ml_nonce=test-nonce-hex',
      },
      body: JSON.stringify({ token: 'raw-token-abc' }),
    });
    return res.headers.get('set-cookie') ?? '';
  }

  it('prod: sets Secure and SameSite=Strict on refresh_token', async () => {
    const cookie = await verifyAndGetCookie('production');
    expect(cookie).toContain('Secure');
    expect(cookie.toLowerCase()).toContain('samesite=strict');
  });

  it('non-prod: does NOT set Secure and sets SameSite=Lax on refresh_token', async () => {
    const cookie = await verifyAndGetCookie('development');
    expect(cookie).not.toContain('Secure');
    expect(cookie.toLowerCase()).toContain('samesite=lax');
  });

  it('always sets HttpOnly on refresh_token regardless of env', async () => {
    const prodCookie = await verifyAndGetCookie('production');
    const devCookie = await verifyAndGetCookie('development');
    expect(prodCookie).toContain('HttpOnly');
    expect(devCookie).toContain('HttpOnly');
  });
});
