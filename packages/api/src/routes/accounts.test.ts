import { and, inArray, isNull, or } from 'drizzle-orm';
import { Gaxios } from 'gaxios';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncMappings as syncMappingsTable } from '@calcloak/shared/schema';
import type { AccountResponse } from '@calcloak/shared/types';

// Mock google-auth-library
vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    generateAuthUrl: vi.fn().mockReturnValue('https://accounts.google.com/o/oauth2/auth?mock=1'),
    getToken: vi.fn().mockResolvedValue({
      tokens: {
        access_token: 'google-access-token',
        refresh_token: 'google-refresh-token',
        expiry_date: 1000000000000,
        id_token: 'mock-google-id-token',
      },
    }),
    setCredentials: vi.fn(),
    verifyIdToken: vi.fn().mockResolvedValue({
      getPayload: vi.fn().mockReturnValue({ sub: 'google-sub-123' }),
    }),
  })),
}));

// Mock googleapis calendar
vi.mock('googleapis', () => ({
  google: {
    calendar: vi.fn().mockReturnValue({
      calendarList: {
        list: vi.fn().mockResolvedValue({
          data: {
            items: [
              { id: 'cal-1', summary: 'My Calendar', accessRole: 'owner' },
              { id: 'cal-2', summary: 'Work Calendar', accessRole: 'writer' },
            ],
            nextPageToken: undefined,
          },
        }),
      },
    }),
    oauth2: vi.fn().mockReturnValue({
      userinfo: {
        get: vi.fn().mockResolvedValue({
          data: { email: 'user@example.com' },
        }),
      },
    }),
  },
}));

// Mock @azure/msal-node
vi.mock('@azure/msal-node', () => ({
  ConfidentialClientApplication: vi.fn().mockImplementation(() => ({
    getAuthCodeUrl: vi.fn().mockResolvedValue('https://login.microsoftonline.com/mock-auth-url'),
    acquireTokenByCode: vi.fn().mockResolvedValue({
      accessToken: 'ms-access-token',
      expiresOn: new Date(Date.now() + 3600000),
      idTokenClaims: {
        preferred_username: 'msuser@example.com',
        oid: 'ms-oid-abc',
        tid: 'ms-tid-xyz',
      },
    }),
    getTokenCache: vi.fn().mockReturnValue({
      serialize: vi.fn().mockReturnValue('{"serializedCache": true}'),
    }),
  })),
}));

// Mock @calcloak/shared/crypto
vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
}));

// Mock jose for state JWT signing/verification
vi.mock('jose', () => ({
  SignJWT: vi.fn().mockImplementation(() => ({
    setProtectedHeader: vi.fn().mockReturnThis(),
    setIssuedAt: vi.fn().mockReturnThis(),
    setExpirationTime: vi.fn().mockReturnThis(),
    setJti: vi.fn().mockReturnThis(),
    sign: vi.fn().mockResolvedValue('signed-state-jwt'),
  })),
  jwtVerify: vi.fn().mockResolvedValue({
    payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value' },
  }),
}));

// Mock pino
vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Mock @sentry/node — expose captureException so tests can assert on it
const mockSentryCaptureException = vi.fn();
vi.mock('@sentry/node', () => ({
  captureException: mockSentryCaptureException,
  getCurrentScope: vi.fn().mockReturnValue({ setUser: vi.fn() }),
}));

// Mock logger — expose error and warn so tests can assert on them alongside Sentry
const mockLoggerError = vi.fn();
const mockLoggerWarn = vi.fn();
vi.mock('../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: mockLoggerError,
  },
  default: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: mockLoggerError,
  },
}));

// Mock @calcloak/engine/sync/queue
const mockEnqueueWebhookSubscribe = vi.fn().mockResolvedValue(undefined);
const mockEnqueueCalendarRefresh = vi.fn().mockResolvedValue(undefined);
vi.mock('@calcloak/engine/sync/queue', () => ({
  getSyncQueue: vi.fn().mockReturnValue({}),
  getWindowRefreshQueue: vi.fn().mockReturnValue({}),
  removeUserSync: vi.fn().mockResolvedValue(undefined),
  removeUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  getCleanupAccountQueue: vi.fn().mockReturnValue({}),
  enqueueCleanupAccount: vi.fn().mockResolvedValue(undefined),
  getCalendarRefreshQueue: vi.fn().mockReturnValue({}),
  enqueueCalendarRefresh: mockEnqueueCalendarRefresh,
  scheduleAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  removeAccountCalendarRefresh: vi.fn().mockResolvedValue(undefined),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  enqueueWebhookSubscribe: mockEnqueueWebhookSubscribe,
}));

vi.mock('@calcloak/engine/auth/tokenManager', () => ({}));

// Mock @calcloak/engine/db/repository — used for getSourceCalendarIdsForAccount in webhook enqueue
const mockGetSourceCalendarIdsForAccount = vi.fn().mockResolvedValue([]);
vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    getSourceCalendarIdsForAccount: mockGetSourceCalendarIdsForAccount,
  }),
}));

// Mock redis lib — OAuth state nonce storage
const mockRedisDel = vi.fn().mockResolvedValue(1);
const mockRedisSet = vi.fn().mockResolvedValue('OK');
// GETDEL for parked OAuth callbacks: returns the value of the latest SET for that key.
const mockRedisGetdel = vi.fn().mockImplementation((key: string) => {
  const calls = mockRedisSet.mock.calls as unknown as [string, string][];
  return Promise.resolve([...calls].reverse().find(call => call[0] === key)?.[1] ?? null);
});
const mockRedisInstance = { del: mockRedisDel, set: mockRedisSet, getdel: mockRedisGetdel };
vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedisInstance),
}));
vi.mock('../lib/redis.js', () => ({
  requireRedisUrl: () => 'redis://localhost:6379',
}));
// requireActive is tested separately — pass through in account-route tests
vi.mock('../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

// Mock verifyAccessToken (used by authMiddleware)
vi.mock('../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);
const FAKE_TOKEN = 'Bearer fake-valid-token';

const accountRow = {
  id: 'account-1',
  userId: 'user-123',
  provider: 'google',
  email: 'user@example.com',
  accessToken: 'encrypted:token',
  refreshToken: 'encrypted:refresh',
  tokenExpiry: 9999999999,
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// Safe projection: what GET /v1/accounts returns (no token fields)
const accountPublicRow = {
  id: 'account-1',
  provider: 'google',
  email: 'user@example.com',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
};

function makeOnConflictMock(returnVal: unknown[]) {
  // Needs to be both awaitable (calendar upserts skip .returning()) and
  // chainable with .returning() (account upserts call .returning())
  const promise = Promise.resolve(returnVal);
  const mock = Object.assign(promise, {
    returning: vi.fn().mockResolvedValue(returnVal),
  });
  return mock;
}

/**
 * Walks a Drizzle SQL object's queryChunks recursively and returns true if the
 * tree contains an isNull(col) node whose column.name === columnName.
 */
function hasIsNullOnColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    if (Array.isArray(n['queryChunks']) && (n['queryChunks'] as unknown[]).length >= 3) {
      const c1 = (n['queryChunks'] as unknown[])[1];
      const c2 = (n['queryChunks'] as unknown[])[2];
      const c1name = (c1 as Record<string, unknown> | null)?.['name'];
      const c2raw = (c2 as Record<string, unknown> | null)?.['value'];
      const c2val = Array.isArray(c2raw) ? (c2raw as unknown[]).join('') : typeof c2raw === 'string' ? c2raw : '';
      if (c1name === columnName && c2val.toLowerCase().includes('null')) {
        return true;
      }
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === 'object') stack.push(item);
        }
      }
      else if (v && typeof v === 'object') {
        stack.push(v);
      }
    }
  }
  return false;
}

function makeWhereResult(rows: unknown[] = [accountRow]): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(() => {
    const p = Promise.resolve(rows);
    (p as unknown as Record<string, unknown>)['groupBy'] = vi.fn().mockResolvedValue([]);
    return p;
  });
}

function makeTxMock(existingRow: Record<string, unknown> | null = null) {
  // Default tx: SELECT FOR UPDATE returns no row (INSERT path).
  // Pass existingRow to simulate an existing account (UPDATE or conflict path).
  const forResult = Promise.resolve(existingRow ? [existingRow] : []);
  const whereForChain = { for: vi.fn().mockReturnValue(forResult) };
  const insertValues = vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue([accountRow]),
  });
  const updateSet = vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([accountRow]),
    }),
  });
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue(whereForChain),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: insertValues,
    }),
    update: vi.fn().mockReturnValue({
      set: updateSet,
    }),
    // Expose inner mocks for direct assertion
    _insertValues: insertValues,
    _updateSet: updateSet,
  };
}

function makeMockDb(overrides: Record<string, unknown> = {}) {
  const whereResult = makeWhereResult();
  const fromChain = {
    innerJoin: vi.fn().mockReturnValue({ where: makeWhereResult() }),
    where: whereResult,
  };
  const txMock = makeTxMock();
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue(fromChain),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue(makeOnConflictMock([accountRow])),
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
    _txMock: txMock,
    ...overrides,
  };
}

async function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'google-client-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-client-secret');
  vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-client-id');
  vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-client-secret');
  vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
  vi.stubEnv('API_BASE_URL', 'https://api.example.com');
  vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

  const { accountsRouter } = await import('./accounts.js');
  const app = new Hono<{ Variables: { db: typeof mockDb; user: { userId: string; role: string } } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/accounts', accountsRouter);
  return app;
}

/**
 * Runs an OAuth callback the way a browser does: provider → public callback (parks the
 * result) → web app → POST /connect/complete as the signed-in user. Returns a redirect-shaped
 * Response so assertions can read `location`. `token: null` sends no session.
 */
async function runCallback(
  app: Awaited<ReturnType<typeof makeApp>>,
  url: string,
  { token = FAKE_TOKEN }: { token?: string | null } = {},
): Promise<Response> {
  const parked = await app.request(url);
  const location = parked.headers.get('location');
  const pending = parked.status === 302 && location ? new URL(location).searchParams.get('pending') : null;
  if (!pending) return parked;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = token;
  const res = await app.request('/v1/accounts/connect/complete', { method: 'POST', headers, body: JSON.stringify({ pending }) });
  if (res.status !== 200) return res;
  const body = await res.json() as { location: string };
  return new Response(null, { status: 302, headers: { location: body.location } });
}

describe('GET /v1/accounts', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns accounts for the authenticated user', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as unknown[];
    expect(Array.isArray(body)).toBe(true);
  });

  it('does not return token fields in the response', async () => {
    // Use a mock that returns only safe projected fields (as Drizzle partial select would in production)
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: makeWhereResult([accountPublicRow]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const account = body[0];
    expect(account).toBeDefined();
    expect(account?.['accessToken']).toBeUndefined();
    expect(account?.['refreshToken']).toBeUndefined();
    expect(account?.['tokenExpiry']).toBeUndefined();
    expect(account?.['id']).toBe('account-1');
    expect(account?.['email']).toBe('user@example.com');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts');

    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns empty array when user has no accounts', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as unknown[];
    expect(body).toEqual([]);
  });
});

describe('GET /v1/accounts/connect/google', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 with Google OAuth URL and signed state parameter', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { url: string };
    expect(typeof body.url).toBe('string');
    expect(body.url).toContain('accounts.google.com');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/google');

    expect(res.status).toBe(401);
  });

  it('signs state JWT with userId and purpose oauth-state', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    // SignJWT was called with userId and purpose
    const calls = vi.mocked(SignJWT).mock.calls as unknown as [Record<string, unknown>][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[0]?.['userId']).toBe('user-123');
    expect(lastCall?.[0]?.['purpose']).toBe('oauth-state');
  });

  // node-fetch (gaxios' default) deterministically fails Google's token-endpoint
  // responses with ERR_STREAM_PREMATURE_CLOSE; the client must use native fetch instead.
  it('constructs the OAuth2Client with a native-fetch transporter', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const results = vi.mocked(OAuth2Client).mock.results;
    const instance = results[results.length - 1]?.value as { transporter?: unknown };
    expect(instance.transporter).toBeInstanceOf(Gaxios);
    expect((instance.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
  });
});

describe('GET /v1/accounts/connect/google/callback', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockEnqueueWebhookSubscribe.mockClear();
    mockGetSourceCalendarIdsForAccount.mockClear();
    mockGetSourceCalendarIdsForAccount.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('validates state, stores encrypted tokens, and redirects to web app', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    expect(location).toContain('app.example.com');
    expect(location).toContain('connected=google');
  });

  it('encrypts tokens before storing', async () => {
    const { encrypt } = await import('@calcloak/shared/crypto');
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(vi.mocked(encrypt)).toHaveBeenCalled();
  });

  // node-fetch (gaxios' default) deterministically fails Google's token-endpoint
  // responses with ERR_STREAM_PREMATURE_CLOSE; the client must use native fetch instead.
  it('constructs the OAuth2Client with a native-fetch transporter', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    const results = vi.mocked(OAuth2Client).mock.results;
    const instance = results[results.length - 1]?.value as { transporter?: unknown };
    expect(instance.transporter).toBeInstanceOf(Gaxios);
    expect((instance.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
  });

  it('returns 400 if state is missing', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if code is missing', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?state=signed-state-jwt',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if state JWT is invalid', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockRejectedValueOnce(new Error('Invalid token'));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=bad-state',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if state JWT has wrong purpose', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'wrong-purpose' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=valid-state',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if Google does not return an email', async () => {
    const { google } = await import('googleapis');
    vi.mocked(google.oauth2).mockReturnValueOnce({
      userinfo: {
        get: vi.fn().mockResolvedValue({ data: {} }),
      },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('email');
  });

  it('redirects to error page when getToken throws', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: vi.fn().mockRejectedValue(new Error('Network error')),
      setCredentials: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
  });

  // a transport-level failure means Google almost certainly never consumed
  // the one-time code, so retrying getToken is safe.
  it('retries getToken on a transient network errno and succeeds on the second attempt', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const { _setOAuthRetryBackoffMsForTests } = await import('./accounts.js');
    _setOAuthRetryBackoffMsForTests(0);
    const transientErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const getTokenMock = vi.fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce({
        tokens: {
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expiry_date: 1000000000000,
          id_token: 'mock-google-id-token',
        },
      });
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: getTokenMock,
      setCredentials: vi.fn(),
      verifyIdToken: vi.fn().mockResolvedValue({
        getPayload: vi.fn().mockReturnValue({ sub: 'google-sub-123' }),
      }),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    expect(getTokenMock).toHaveBeenCalledTimes(2);
  });

  // Non-transient failures (e.g. an invalid/already-consumed code) must fail fast —
  // retrying would be pointless and would delay the error redirect.
  it('does not retry getToken on a non-transient error (invalid_grant) and still redirects oauth_failed', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const terminalErr = Object.assign(new Error('invalid_grant'), {
      response: { data: { error: 'invalid_grant' } },
    });
    const getTokenMock = vi.fn().mockRejectedValue(terminalErr);
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: getTokenMock,
      setCredentials: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(getTokenMock).toHaveBeenCalledTimes(1);
  });

  // A code string that IS an errno but NOT in the transient allow-list must also
  // fail fast — only the specific known-transient codes are worth retrying.
  it('does not retry getToken when the errno is not in the transient allow-list (EACCES)', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const nonTransientErr = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const getTokenMock = vi.fn().mockRejectedValue(nonTransientErr);
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: getTokenMock,
      setCredentials: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(getTokenMock).toHaveBeenCalledTimes(1);
  });

  // Proves the retry loop halts at maxAttempts (3) rather than looping forever
  // or off-by-one — a PERSISTENT transient errno must still eventually fail.
  it('stops retrying getToken after 3 attempts when the transient errno persists', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const { _setOAuthRetryBackoffMsForTests } = await import('./accounts.js');
    _setOAuthRetryBackoffMsForTests(0);
    const transientErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const getTokenMock = vi.fn().mockRejectedValue(transientErr);
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: getTokenMock,
      setCredentials: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(getTokenMock).toHaveBeenCalledTimes(3);
  });

  // Retry coverage for a site other than getToken — userinfo.get() had zero
  // retry-loop coverage prior to this test.
  it('retries userinfo.get() on a transient network errno and succeeds on the second attempt', async () => {
    const { google } = await import('googleapis');
    const { _setOAuthRetryBackoffMsForTests } = await import('./accounts.js');
    _setOAuthRetryBackoffMsForTests(0);
    const transientErr = Object.assign(new Error('socket hang up'), { code: 'ETIMEDOUT' });
    const userinfoGetMock = vi.fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce({ data: { email: 'user@example.com' } });
    vi.mocked(google.oauth2).mockReturnValueOnce({
      userinfo: { get: userinfoGetMock },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    expect(userinfoGetMock).toHaveBeenCalledTimes(2);
  });

  // Retry coverage for calendarList.list() — the third Google call site wrapped
  // in retryOnTransientNetworkError; previously untested with a `.code`-bearing
  // rejection, so its retry branch could be silently dropped by a refactor.
  it('retries calendarList.list() on a transient network errno and succeeds on the second attempt', async () => {
    const { google } = await import('googleapis');
    const { _setOAuthRetryBackoffMsForTests } = await import('./accounts.js');
    _setOAuthRetryBackoffMsForTests(0);
    const transientErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const calendarListMock = vi.fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce({
        data: {
          items: [{ id: 'cal-1', summary: 'My Calendar', accessRole: 'owner' }],
          nextPageToken: undefined,
        },
      });
    vi.mocked(google.calendar).mockReturnValueOnce({
      calendarList: { list: calendarListMock },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    expect(calendarListMock).toHaveBeenCalledTimes(2);
  });

  it('inserts calendars with a SINGLE batched db.insert call (not N+1) for Google', async () => {
    // The googleapis mock returns 2 calendars. The callback must call db.insert(calendars) ONCE
    // with both rows, not once per calendar.
    const insertValuesMock = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue(Promise.resolve([])),
    });
    const mockDb = makeMockDb({
      insert: vi.fn().mockReturnValue({ values: insertValuesMock }),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    // Only ONE insert call for calendars (the account insert happens inside the tx mock, not db.insert)
    const calInsertCalls = (insertValuesMock.mock.calls as unknown as [unknown[]][])
      .filter(([args]) => Array.isArray(args) && (args as Record<string, unknown>[]).some(r => 'externalId' in r));
    expect(calInsertCalls).toHaveLength(1);
    // That single call must carry all 2 calendars
    const batchRows = calInsertCalls[0]?.[0] as Record<string, unknown>[];
    expect(batchRows).toHaveLength(2);
    expect(batchRows.map(r => r['externalId'])).toContain('cal-1');
    expect(batchRows.map(r => r['externalId'])).toContain('cal-2');
  });

  it('does not call db.insert for calendars when provider returns empty list (Google)', async () => {
    const { google } = await import('googleapis');
    vi.mocked(google.calendar).mockReturnValueOnce({
      calendarList: {
        list: vi.fn().mockResolvedValue({ data: { items: [], nextPageToken: undefined } }),
      },
    } as never);

    const insertValuesMock = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockResolvedValue([]) });
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    // values() must NOT have been called with a calendar row (no calendars to upsert)
    const calInsertCalls = (insertValuesMock.mock.calls as unknown as [unknown[]][])
      .filter(([args]) => Array.isArray(args) && (args as Record<string, unknown>[]).some(r => 'externalId' in r));
    expect(calInsertCalls).toHaveLength(0);
  });

  it('upserts calendars via onConflictDoUpdate (on-conflict UPDATE path) for Google', async () => {
    const onConflictDoUpdateMock = vi.fn().mockReturnValue(Promise.resolve([]));
    const insertValuesMock = vi.fn().mockReturnValue({ onConflictDoUpdate: onConflictDoUpdateMock });
    const mockDb = makeMockDb({ insert: vi.fn().mockReturnValue({ values: insertValuesMock }) });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    // The calendar insert must use onConflictDoUpdate (not ignore/nothing)
    expect(onConflictDoUpdateMock).toHaveBeenCalledOnce();
    const conflictArg = (onConflictDoUpdateMock.mock.calls as unknown as [Record<string, unknown>][])[0]?.[0];
    // Must define a set payload (UPDATE on conflict, not skip)
    expect(conflictArg?.['set']).toBeDefined();
  });

  it('does not enqueue webhook-subscribe when account has no source calendars (fresh Google connect)', async () => {
    // mockGetSourceCalendarIdsForAccount already returns [] in beforeEach
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(mockEnqueueWebhookSubscribe).not.toHaveBeenCalled();
  });

  it('enqueues webhook-subscribe jobs for each source calendar on Google reconnect with existing mappings', async () => {
    mockGetSourceCalendarIdsForAccount.mockResolvedValueOnce(['src-cal-id-1', 'src-cal-id-2']);
    mockEnqueueWebhookSubscribe.mockClear();

    // The new webhook path does db.select for calendar isWritable/calendarKind lookup.
    // Return 2 writable calendar rows so both IDs get enqueued.
    const calendarRows = [
      { id: 'src-cal-id-1', isWritable: true, calendarKind: 'primary' },
      { id: 'src-cal-id-2', isWritable: true, calendarKind: 'secondary' },
    ];
    const calendarChain = {
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: makeWhereResult() }),
        where: makeWhereResult(calendarRows),
      }),
    };
    // First select: user-status check (must return active); subsequent selects: calendar rows
    const userStatusChain = {
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ status: 'active' }]) }),
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValueOnce(userStatusChain).mockReturnValue(calendarChain),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(mockEnqueueWebhookSubscribe).toHaveBeenCalledTimes(2);
    const calls = mockEnqueueWebhookSubscribe.mock.calls as unknown as [unknown, string, boolean][];
    expect(calls.map(([, id]) => id)).toContain('src-cal-id-1');
    expect(calls.map(([, id]) => id)).toContain('src-cal-id-2');
    // force=false — deduplicated only while in flight; webhook-renewal handles staleness
    expect(calls.every(([, , force]) => force === false)).toBe(true);
  });

  it('does not block the OAuth flow if enqueueWebhookSubscribe rejects (Google)', async () => {
    mockGetSourceCalendarIdsForAccount.mockResolvedValueOnce(['src-cal-id-1', 'src-cal-id-2']);
    mockEnqueueWebhookSubscribe.mockRejectedValueOnce(new Error('queue failed'));
    // Second enqueue succeeds — ensures per-iteration error handling, not all-or-nothing

    const calendarRows = [
      { id: 'src-cal-id-1', isWritable: true, calendarKind: 'primary' },
      { id: 'src-cal-id-2', isWritable: true, calendarKind: 'secondary' },
    ];
    const calendarChain = {
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: makeWhereResult() }),
        where: makeWhereResult(calendarRows),
      }),
    };
    const userStatusChain = {
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ status: 'active' }]) }),
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValueOnce(userStatusChain).mockReturnValue(calendarChain),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    // Both enqueue attempts were made (first failed, second succeeded)
    expect(mockEnqueueWebhookSubscribe).toHaveBeenCalledTimes(2);
  });

  // U.2 — new Google identity → INSERT path
  it('uses a transaction and inserts a new account when no existing identity row exists (U.2)', async () => {
    // Default makeMockDb tx: SELECT FOR UPDATE returns [] → INSERT path
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    // Transaction must have been called (identity-keyed, not email-keyed)
    expect(mockDb.transaction).toHaveBeenCalledOnce();
    // INSERT path: tx.insert was called, NOT tx.update
    expect(txMock.insert).toHaveBeenCalledOnce();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  // U.43 — same user, existing Google identity, DIFFERENT email → UPDATE existing row (email mutated)
  it('updates existing row and mutates email when same user reconnects with a different email (U.43)', async () => {
    const existingRow = { ...accountRow, userId: 'user-123', providerAccountId: 'google-sub-123', providerTenantId: '', email: 'old@example.com', deletedAt: null };
    const txMock = makeTxMock(existingRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    // UPDATE path: tx.update was called, tx.insert was NOT
    expect(txMock.update).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
    // The set(...) payload must carry the new email (proves email is mutated, not silently dropped)
    const setArgs = txMock._updateSet.mock.calls as unknown as [Record<string, unknown>][];
    expect(setArgs[0]?.[0]?.['email']).toBe('user@example.com');
  });

  // U.5 — same user, soft-deleted Google identity row → restored (deletedAt cleared, status active)
  it('restores soft-deleted account (clears deletedAt, sets status active) when same user reconnects (U.5)', async () => {
    const softDeletedRow = { ...accountRow, userId: 'user-123', providerAccountId: 'google-sub-123', providerTenantId: '', deletedAt: '2026-01-01T00:00:00.000Z' };
    const txUpdateSetWhereMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...accountRow, deletedAt: null, status: 'active' }]),
    });
    const txUpdateSetMock = vi.fn().mockReturnValue({ where: txUpdateSetWhereMock });
    const txUpdateMock = vi.fn().mockReturnValue({ set: txUpdateSetMock });
    const forResult = Promise.resolve([softDeletedRow]);
    const txMock = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ for: vi.fn().mockReturnValue(forResult) }),
        }),
      }),
      insert: vi.fn(),
      update: txUpdateMock,
    };
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=google');
    // Must UPDATE (restore), not INSERT
    expect(txUpdateMock).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
    // UPDATE set must clear deletedAt and set status active
    const setArgs = txUpdateSetMock.mock.calls as unknown as Record<string, unknown>[][];
    const setArg = setArgs[0]?.[0];
    expect(setArg?.['deletedAt']).toBeNull();
    expect(setArg?.['status']).toBe('active');
  });

  // U.3b / scenarios B.5, C.4, C.9 — DIFFERENT user, same Google identity → 409 (no mutation)
  it('returns 409 ACCOUNT_OWNED_BY_OTHER_USER when Google identity is already owned by a different user (U.3b)', async () => {
    // TX SELECT FOR UPDATE returns a row owned by a DIFFERENT user
    const otherUserRow = { ...accountRow, userId: 'other-user-999', providerAccountId: 'google-sub-123', providerTenantId: '' };
    const txMock = makeTxMock(otherUserRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ACCOUNT_OWNED_BY_OTHER_USER');
    expect(body.error.message).toContain('Google');
    // Must NOT call tx.insert or tx.update — conflict is returned immediately
    expect(txMock.insert).not.toHaveBeenCalled();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  // U.72 — soft-deleted Google identity owned by DIFFERENT user → 409 (identity key includes ALL rows)
  it('returns 409 when soft-deleted Google identity is owned by a different user (U.72)', async () => {
    // Unlike the old email-based check, identity lookup includes soft-deleted rows.
    // A soft-deleted row of a DIFFERENT user still 409s.
    const softDeletedOtherUserRow = { ...accountRow, userId: 'other-user-999', providerAccountId: 'google-sub-123', providerTenantId: '', deletedAt: '2026-01-01T00:00:00.000Z' };
    const txMock = makeTxMock(softDeletedOtherUserRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ACCOUNT_OWNED_BY_OTHER_USER');
    // No mutation must have occurred
    expect(txMock.insert).not.toHaveBeenCalled();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  // Resolution is identity-based, not email-based (proves the cutover)
  // Same email as an existing account but a DIFFERENT providerAccountId → INSERT (new identity, no conflict)
  it('treats same email + different providerAccountId as a new INSERT, not an update (U.4)', async () => {
    // TX SELECT FOR UPDATE returns empty — no row for this identity — even though the email
    // matches an existing account. Proves identity columns drive the lookup, not email.
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    // The OAuth flow returns email 'user@example.com' (mock default) — same as accountRow —
    // but the identity (providerAccountId='google-sub-123') has no matching row (txMock(null)).
    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=google');
    // Must INSERT (identity not found) — never UPDATE
    expect(txMock.insert).toHaveBeenCalledOnce();
    expect(txMock.update).not.toHaveBeenCalled();
    // The INSERT values must include the identity columns from the id_token, not email
    const insertCall = (txMock._insertValues.mock.calls as unknown as [Record<string, unknown>][])
      .find(([args]) => 'userId' in args);
    expect(insertCall?.[0]?.['providerAccountId']).toBe('google-sub-123');
    expect(insertCall?.[0]?.['providerTenantId']).toBe('');
  });
});

describe('GET /v1/accounts/connect/microsoft', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 with Microsoft OAuth URL and signed state parameter', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/microsoft', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { url: string };
    expect(typeof body.url).toBe('string');
    expect(body.url).toContain('login.microsoftonline.com');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/microsoft');

    expect(res.status).toBe(401);
  });

  it('calls getAuthCodeUrl with prompt: consent (WB11)', async () => {
    const mockGetAuthCodeUrl = vi.fn().mockResolvedValue('https://login.microsoftonline.com/mock-auth-url');
    const { ConfidentialClientApplication } = await import('@azure/msal-node');
    vi.mocked(ConfidentialClientApplication).mockImplementationOnce(() => ({
      getAuthCodeUrl: mockGetAuthCodeUrl,
      acquireTokenByCode: vi.fn(),
      getTokenCache: vi.fn().mockReturnValue({ serialize: vi.fn() }),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/microsoft', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockGetAuthCodeUrl).toHaveBeenCalledOnce();
    const calls = mockGetAuthCodeUrl.mock.calls as unknown as [Record<string, unknown>][];
    const callArg = calls[0]?.[0];
    expect(callArg?.['prompt']).toBe('consent');
  });
});

describe('GET /v1/accounts/connect/microsoft/callback', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
    mockEnqueueWebhookSubscribe.mockClear();
    mockGetSourceCalendarIdsForAccount.mockClear();
    mockGetSourceCalendarIdsForAccount.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('validates state, stores encrypted tokens, and redirects to web app', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    expect(location).toContain('app.example.com');
    expect(location).toContain('connected=microsoft');
  });

  it('returns 400 if state is missing', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if state JWT is invalid', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockRejectedValueOnce(new Error('Invalid token'));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=bad-state',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 if Microsoft does not return an email in token claims', async () => {
    const msal = await import('@azure/msal-node');
    vi.mocked(msal.ConfidentialClientApplication).mockImplementationOnce(() => ({
      getAuthCodeUrl: vi.fn(),
      acquireTokenByCode: vi.fn().mockResolvedValue({
        accessToken: 'ms-access-token',
        expiresOn: new Date(Date.now() + 3600000),
        idTokenClaims: {},
      }),
      getTokenCache: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('email');
  });

  it('upserts calendars with accessRole derived from canEdit (batched insert)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [
          { id: 'ms-cal-writer', name: 'My Calendar', canEdit: true },
          { id: 'ms-cal-reader', name: 'Shared Calendar', canEdit: false },
        ],
        '@odata.nextLink': undefined,
      }),
    }));

    const insertValuesMock = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue(Promise.resolve([])),
    });
    const mockDb = makeMockDb({
      insert: vi.fn().mockReturnValue({ values: insertValuesMock }),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);

    // Batch insert: values() called once with an array containing both rows
    const calInsertCalls = (insertValuesMock.mock.calls as unknown as [unknown[]][])
      .filter(([args]) => Array.isArray(args) && (args as Record<string, unknown>[]).some(r => 'externalId' in r));
    expect(calInsertCalls).toHaveLength(1);
    const batchRows = calInsertCalls[0]?.[0] as Record<string, unknown>[];

    const writerRow = batchRows.find(r => r['externalId'] === 'ms-cal-writer');
    const readerRow = batchRows.find(r => r['externalId'] === 'ms-cal-reader');

    expect(writerRow?.['accessRole']).toBe('writer');
    expect(readerRow?.['accessRole']).toBe('reader');
  });

  // the paginated Microsoft calendar-list fetch() is a raw undici call —
  // getErrorCode() detects its errno directly (err.cause.code), so wrapping it
  // in retryOnTransientNetworkError is safe. Previously untested with a
  // `.code`-bearing rejection, so the retry branch could be silently dropped.
  it('retries the Microsoft calendar-list fetch() on a transient network errno and succeeds on the second attempt', async () => {
    const { _setOAuthRetryBackoffMsForTests } = await import('./accounts.js');
    _setOAuthRetryBackoffMsForTests(0);
    const transientErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue({
          'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
          '@odata.nextLink': undefined,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=microsoft');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('inserts calendars with a SINGLE batched db.insert call (not N+1) for Microsoft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [
          { id: 'ms-cal-1', name: 'Calendar 1', canEdit: true },
          { id: 'ms-cal-2', name: 'Calendar 2', canEdit: false },
          { id: 'ms-cal-3', name: 'Calendar 3', canEdit: true },
        ],
        '@odata.nextLink': undefined,
      }),
    }));

    const insertValuesMock = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue(Promise.resolve([])),
    });
    const mockDb = makeMockDb({
      insert: vi.fn().mockReturnValue({ values: insertValuesMock }),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    // ONE insert call with all 3 calendars
    const calInsertCalls = (insertValuesMock.mock.calls as unknown as [unknown[]][])
      .filter(([args]) => Array.isArray(args) && (args as Record<string, unknown>[]).some(r => 'externalId' in r));
    expect(calInsertCalls).toHaveLength(1);
    const batchRows = calInsertCalls[0]?.[0] as Record<string, unknown>[];
    expect(batchRows).toHaveLength(3);
    expect(batchRows.map(r => r['externalId'])).toContain('ms-cal-1');
    expect(batchRows.map(r => r['externalId'])).toContain('ms-cal-3');
  });

  it('does not call db.insert for calendars when provider returns empty list (Microsoft)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ 'value': [], '@odata.nextLink': undefined }),
    }));

    const insertValuesMock = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockResolvedValue([]) });
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    // values() must NOT have been called with a calendar row
    const calInsertCalls = (insertValuesMock.mock.calls as unknown as [unknown[]][])
      .filter(([args]) => Array.isArray(args) && (args as Record<string, unknown>[]).some(r => 'externalId' in r));
    expect(calInsertCalls).toHaveLength(0);
  });

  it('upserts calendars via onConflictDoUpdate (on-conflict UPDATE path) for Microsoft', async () => {
    const onConflictDoUpdateMock = vi.fn().mockReturnValue(Promise.resolve([]));
    const insertValuesMock = vi.fn().mockReturnValue({ onConflictDoUpdate: onConflictDoUpdateMock });
    const mockDb = makeMockDb({ insert: vi.fn().mockReturnValue({ values: insertValuesMock }) });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(onConflictDoUpdateMock).toHaveBeenCalledOnce();
    const conflictArg = (onConflictDoUpdateMock.mock.calls as unknown as [Record<string, unknown>][])[0]?.[0];
    expect(conflictArg?.['set']).toBeDefined();
  });

  it('does not enqueue webhook-subscribe when account has no source calendars (fresh Microsoft connect)', async () => {
    // mockGetSourceCalendarIdsForAccount already returns [] in beforeEach
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(mockEnqueueWebhookSubscribe).not.toHaveBeenCalled();
  });

  it('enqueues webhook-subscribe jobs for each source calendar on Microsoft reconnect with existing mappings', async () => {
    mockGetSourceCalendarIdsForAccount.mockResolvedValueOnce(['ms-src-cal-1']);
    mockEnqueueWebhookSubscribe.mockClear();

    const calendarRows = [{ id: 'ms-src-cal-1', isWritable: true, calendarKind: 'primary' }];
    const calendarChain = {
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: makeWhereResult() }),
        where: makeWhereResult(calendarRows),
      }),
    };
    const userStatusChain = {
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ status: 'active' }]) }),
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValueOnce(userStatusChain).mockReturnValue(calendarChain),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(mockEnqueueWebhookSubscribe).toHaveBeenCalledTimes(1);
    const calls = mockEnqueueWebhookSubscribe.mock.calls as unknown as [unknown, string, boolean][];
    expect(calls[0]?.[1]).toBe('ms-src-cal-1');
    // force=false — deduplicated only while in flight; webhook-renewal handles staleness
    expect(calls[0]?.[2]).toBe(false);
  });

  it('does not block the OAuth flow if enqueueWebhookSubscribe rejects (Microsoft)', async () => {
    mockGetSourceCalendarIdsForAccount.mockResolvedValueOnce(['ms-src-cal-1', 'ms-src-cal-2']);
    mockEnqueueWebhookSubscribe.mockRejectedValueOnce(new Error('queue failed'));
    // Second enqueue succeeds — ensures per-iteration error handling, not all-or-nothing

    const calendarRows = [
      { id: 'ms-src-cal-1', isWritable: true, calendarKind: 'primary' },
      { id: 'ms-src-cal-2', isWritable: true, calendarKind: 'secondary' },
    ];
    const calendarChain = {
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: makeWhereResult() }),
        where: makeWhereResult(calendarRows),
      }),
    };
    const userStatusChain = {
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ status: 'active' }]) }),
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValueOnce(userStatusChain).mockReturnValue(calendarChain),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=microsoft');
    // Both enqueue attempts were made (first failed, second succeeded)
    expect(mockEnqueueWebhookSubscribe).toHaveBeenCalledTimes(2);
  });

  // U.2 (Microsoft) — new Microsoft identity → INSERT path
  it('uses a transaction and inserts a new account when no existing Microsoft identity row exists (U.2)', async () => {
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('connected=microsoft');
    expect(mockDb.transaction).toHaveBeenCalledOnce();
    expect(txMock.insert).toHaveBeenCalledOnce();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  // U.43 (Microsoft) — same user, existing Microsoft identity, DIFFERENT email → UPDATE row (email mutated)
  it('updates existing row and mutates email when same Microsoft user reconnects with a different email (U.43)', async () => {
    const existingRow = { ...accountRow, userId: 'user-123', provider: 'microsoft', providerAccountId: 'ms-oid-abc', providerTenantId: 'ms-tid-xyz', email: 'old@outlook.com', deletedAt: null };
    const txMock = makeTxMock(existingRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(txMock.update).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
    // The set(...) payload must carry the new email (proves email is mutated, not silently dropped)
    const msSetArgs = txMock._updateSet.mock.calls as unknown as [Record<string, unknown>][];
    expect(msSetArgs[0]?.[0]?.['email']).toBe('msuser@example.com');
  });

  // U.5, Microsoft — same user, soft-deleted Microsoft identity → restored
  it('restores soft-deleted Microsoft account (clears deletedAt, sets status active) when same user reconnects (U.5)', async () => {
    const softDeletedRow = { ...accountRow, userId: 'user-123', provider: 'microsoft', providerAccountId: 'ms-oid-abc', providerTenantId: 'ms-tid-xyz', deletedAt: '2026-01-01T00:00:00.000Z' };
    const txUpdateSetWhereMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...accountRow, deletedAt: null, status: 'active' }]),
    });
    const txUpdateSetMock = vi.fn().mockReturnValue({ where: txUpdateSetWhereMock });
    const txUpdateMock = vi.fn().mockReturnValue({ set: txUpdateSetMock });
    const forResult = Promise.resolve([softDeletedRow]);
    const txMock = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ for: vi.fn().mockReturnValue(forResult) }),
        }),
      }),
      insert: vi.fn(),
      update: txUpdateMock,
    };
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(txUpdateMock).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
    const msSetArgs = txUpdateSetMock.mock.calls as unknown as Record<string, unknown>[][];
    const msSetArg = msSetArgs[0]?.[0];
    expect(msSetArg?.['deletedAt']).toBeNull();
    expect(msSetArg?.['status']).toBe('active');
  });

  // U.3b (Microsoft) — DIFFERENT user, same Microsoft identity → 409
  it('returns 409 ACCOUNT_OWNED_BY_OTHER_USER when Microsoft identity is already owned by a different user (U.3b)', async () => {
    const otherUserRow = { ...accountRow, userId: 'other-user-999', provider: 'microsoft', providerAccountId: 'ms-oid-abc', providerTenantId: 'ms-tid-xyz' };
    const txMock = makeTxMock(otherUserRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ACCOUNT_OWNED_BY_OTHER_USER');
    expect(body.error.message).toContain('Microsoft');
    expect(txMock.insert).not.toHaveBeenCalled();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  // U.72 (Microsoft) — soft-deleted identity owned by DIFFERENT user → 409
  it('returns 409 when soft-deleted Microsoft identity is owned by a different user (U.72)', async () => {
    const softDeletedOtherUserRow = { ...accountRow, userId: 'other-user-999', provider: 'microsoft', providerAccountId: 'ms-oid-abc', providerTenantId: 'ms-tid-xyz', deletedAt: '2026-01-01T00:00:00.000Z' };
    const txMock = makeTxMock(softDeletedOtherUserRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ACCOUNT_OWNED_BY_OTHER_USER');
    // No mutation must have occurred
    expect(txMock.insert).not.toHaveBeenCalled();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  it('redirects to ?error=oauth_failed and does not follow @odata.nextLink pointing off-origin (SSRF guard)', async () => {
    const evilUrl = 'https://evil.com/steal?token=x';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue({
          'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
          '@odata.nextLink': evilUrl,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    // Verify fetch was only called once — the evil URL was never fetched
    expect(fetchMock).toHaveBeenCalledOnce();
    const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
    expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
  });
});

// ─── Q2 Step 2: Provider identity claim capture (additive only) ───────────

describe('Q2 — Google identity claims capture (GET /v1/accounts/connect/google/callback)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    // Clear before each test so previous test's calls don't bleed in
    mockLoggerWarn.mockClear();
    mockSentryCaptureException.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('populates providerAccountId=sub and providerTenantId="" when id_token verifies successfully', async () => {
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    // Account INSERT happens inside the transaction — use _insertValues (pre-typed inner mock)
    const accountInsertCall = (txMock._insertValues.mock.calls as unknown as [Record<string, unknown>][])
      .find(([args]) => 'userId' in args);

    expect(accountInsertCall?.[0]?.['providerAccountId']).toBe('google-sub-123');
    expect(accountInsertCall?.[0]?.['providerTenantId']).toBe('');
  });

  it('includes providerAccountId and providerTenantId in the transaction INSERT values', async () => {
    // With the identity-keyed transaction, there is no onConflictDoUpdate.
    // Verify that the identity columns are passed in the INSERT values.
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    const accountInsertCall = (txMock._insertValues.mock.calls as unknown as [Record<string, unknown>][])
      .find(([args]) => 'userId' in args);
    expect(accountInsertCall?.[0]?.['providerAccountId']).toBe('google-sub-123');
    expect(accountInsertCall?.[0]?.['providerTenantId']).toBe('');
  });

  it('redirects to ?error=identity_unavailable when id_token is absent from token response', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: vi.fn().mockResolvedValue({
        tokens: {
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expiry_date: 1000000000000,
          // no id_token
        },
      }),
      setCredentials: vi.fn(),
      verifyIdToken: vi.fn(),
    } as never));

    const insertMock = vi.fn();
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=identity_unavailable');
    // No account must be upserted
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('redirects to ?error=identity_unavailable when verifyIdToken throws', async () => {
    // verifyIdToken called and rejected = the mandatory verification path ran.
    // A future refactor that skips verification must fail this test.
    const verifyIdTokenMock = vi.fn().mockRejectedValue(new Error('invalid signature'));
    const { OAuth2Client } = await import('google-auth-library');
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: vi.fn().mockResolvedValue({
        tokens: {
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expiry_date: 1000000000000,
          id_token: 'bad-id-token',
        },
      }),
      setCredentials: vi.fn(),
      verifyIdToken: verifyIdTokenMock,
    } as never));

    const insertMock = vi.fn();
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(verifyIdTokenMock).toHaveBeenCalledOnce();
    // Verification must have rejected
    await expect(verifyIdTokenMock.mock.results[0]?.value as Promise<unknown>).rejects.toThrow('invalid signature');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=identity_unavailable');

    // Warning logged + Sentry notified
    expect(mockLoggerWarn).toHaveBeenCalled();
    expect(mockSentryCaptureException).toHaveBeenCalled();
    // No account must be upserted
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('redirects to ?error=identity_unavailable when id_token is present but payload.sub is missing', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: vi.fn().mockResolvedValue({
        tokens: {
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expiry_date: 1000000000000,
          id_token: 'token-without-sub',
        },
      }),
      setCredentials: vi.fn(),
      verifyIdToken: vi.fn().mockResolvedValue({
        getPayload: vi.fn().mockReturnValue({}), // no sub
      }),
    } as never));

    const insertMock = vi.fn();
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=identity_unavailable');
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe('Q2 — Microsoft identity claims capture (GET /v1/accounts/connect/microsoft/callback)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
    // Clear before each test so previous test's calls don't bleed in
    mockLoggerWarn.mockClear();
    mockSentryCaptureException.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('populates providerAccountId=oid and providerTenantId=tid from idTokenClaims', async () => {
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    const accountInsertCall = (txMock._insertValues.mock.calls as unknown as [Record<string, unknown>][])
      .find(([args]) => 'userId' in args);

    expect(accountInsertCall?.[0]?.['providerAccountId']).toBe('ms-oid-abc');
    expect(accountInsertCall?.[0]?.['providerTenantId']).toBe('ms-tid-xyz');
  });

  it('includes providerAccountId and providerTenantId in the transaction INSERT values', async () => {
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    const accountInsertCall = (txMock._insertValues.mock.calls as unknown as [Record<string, unknown>][])
      .find(([args]) => 'userId' in args);
    expect(accountInsertCall?.[0]?.['providerAccountId']).toBe('ms-oid-abc');
    expect(accountInsertCall?.[0]?.['providerTenantId']).toBe('ms-tid-xyz');
  });

  it('redirects to ?error=identity_unavailable when oid/tid missing from idTokenClaims', async () => {
    const msal = await import('@azure/msal-node');
    vi.mocked(msal.ConfidentialClientApplication).mockImplementationOnce(() => ({
      getAuthCodeUrl: vi.fn(),
      acquireTokenByCode: vi.fn().mockResolvedValue({
        accessToken: 'ms-access-token',
        expiresOn: new Date(Date.now() + 3600000),
        idTokenClaims: { preferred_username: 'msuser@example.com' }, // no oid/tid
      }),
      getTokenCache: vi.fn().mockReturnValue({
        serialize: vi.fn().mockReturnValue('{}'),
      }),
    } as never));

    const insertMock = vi.fn();
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=identity_unavailable');

    // Warning logged; Sentry not called (missing claims, not an exception)
    expect(mockLoggerWarn).toHaveBeenCalled();
    expect(mockSentryCaptureException).not.toHaveBeenCalled();
    // No account must be upserted
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('redirects to ?error=identity_unavailable when only tid is missing from idTokenClaims', async () => {
    const msal = await import('@azure/msal-node');
    vi.mocked(msal.ConfidentialClientApplication).mockImplementationOnce(() => ({
      getAuthCodeUrl: vi.fn(),
      acquireTokenByCode: vi.fn().mockResolvedValue({
        accessToken: 'ms-access-token',
        expiresOn: new Date(Date.now() + 3600000),
        idTokenClaims: { preferred_username: 'msuser@example.com', oid: 'some-oid' }, // no tid
      }),
      getTokenCache: vi.fn().mockReturnValue({
        serialize: vi.fn().mockReturnValue('{}'),
      }),
    } as never));

    const insertMock = vi.fn();
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=identity_unavailable');
    expect(insertMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Reconnect identity guard
// ---------------------------------------------------------------------------

describe('GET /v1/accounts/connect/google — accountId param', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeSignJWTSpy() {
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    return mockSignInstance;
  }

  it('embeds expectedProviderAccountId (but NOT expectedProviderTenantId, empty for Google) when accountId is owned by the user and matches the provider', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = makeSignJWTSpy();
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const identityRow = { providerAccountId: 'google-sub-999', providerTenantId: '' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([identityRow]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/google?accountId=acc-broken', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const calls = vi.mocked(SignJWT).mock.calls as unknown as [Record<string, unknown>][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[0]?.['expectedProviderAccountId']).toBe('google-sub-999');
    expect(lastCall?.[0]).not.toHaveProperty('expectedProviderTenantId');
  });

  it('returns 400 VALIDATION_ERROR when accountId does not exist / is not owned by the user / is the wrong provider', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/google?accountId=not-mine', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('does not embed any expected identity when accountId is omitted (new-account connect flow)', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = makeSignJWTSpy();
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const calls = vi.mocked(SignJWT).mock.calls as unknown as [Record<string, unknown>][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[0]).not.toHaveProperty('expectedProviderAccountId');
    expect(lastCall?.[0]).not.toHaveProperty('expectedProviderTenantId');
  });
});

describe('GET /v1/accounts/connect/google/callback — identity mismatch', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('proceeds and updates the existing row when the actual identity matches the expected identity (same-account reconnect)', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', expectedProviderAccountId: 'google-sub-123' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const existingRow = { ...accountRow, userId: 'user-123', providerAccountId: 'google-sub-123', providerTenantId: '', deletedAt: null };
    const txMock = makeTxMock(existingRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=google');
    expect(txMock.update).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
  });

  it('redirects to ?error=reconnect_account_mismatch and does NOT run the upsert when the actual identity does not match', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', expectedProviderAccountId: 'different-google-sub' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=reconnect_account_mismatch');
    // No account may be created or updated
    expect(mockDb.transaction).not.toHaveBeenCalled();

    // Audit event fired for the rejected mismatch (fire-and-forget; wait a tick)
    await Promise.resolve();
    expect(insertMock).toHaveBeenCalled();
    const valuesArg = (insertValuesMock.mock.calls as unknown as [{ eventType: string; userId: string; externalSystem: string | null; metadata: unknown }][])[0]?.[0];
    expect(valuesArg?.eventType).toBe('oauth_reconnect_mismatch');
    expect(valuesArg?.userId).toBe('user-123');
    expect(valuesArg?.externalSystem).toBe('google');
    // Must NOT log the raw provider identity (sub)
    expect(JSON.stringify(valuesArg)).not.toContain('different-google-sub');
  });

  it('proceeds as before when no expected identity is present in the state (regression)', async () => {
    // Default jwtVerify mock carries no expectedProviderAccountId
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=google');
  });
});

describe('GET /v1/accounts/connect/microsoft — accountId param', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('embeds expectedProviderAccountId and expectedProviderTenantId when accountId is owned by the user and matches the provider', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const identityRow = { providerAccountId: 'ms-oid-999', providerTenantId: 'ms-tid-999' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([identityRow]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/microsoft?accountId=acc-broken', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const calls = vi.mocked(SignJWT).mock.calls as unknown as [Record<string, unknown>][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[0]?.['expectedProviderAccountId']).toBe('ms-oid-999');
    expect(lastCall?.[0]?.['expectedProviderTenantId']).toBe('ms-tid-999');
  });

  it('returns 400 VALIDATION_ERROR when accountId does not exist / is not owned by the user / is the wrong provider', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/microsoft?accountId=not-mine', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  // W1 — Microsoft mirror of the Google "omitted accountId" test above.
  it('does not embed any expected identity when accountId is omitted (new-account connect flow)', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/microsoft', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const calls = vi.mocked(SignJWT).mock.calls as unknown as [Record<string, unknown>][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[0]).not.toHaveProperty('expectedProviderAccountId');
    expect(lastCall?.[0]).not.toHaveProperty('expectedProviderTenantId');
  });
});

describe('GET /v1/accounts/connect/microsoft/callback — identity mismatch', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('proceeds and updates the existing row when oid+tid match the expected identity (same-account reconnect)', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', expectedProviderAccountId: 'ms-oid-abc', expectedProviderTenantId: 'ms-tid-xyz' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const existingRow = { ...accountRow, userId: 'user-123', provider: 'microsoft', providerAccountId: 'ms-oid-abc', providerTenantId: 'ms-tid-xyz', deletedAt: null };
    const txMock = makeTxMock(existingRow);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=microsoft');
    expect(txMock.update).toHaveBeenCalledOnce();
    expect(txMock.insert).not.toHaveBeenCalled();
  });

  it('redirects to ?error=reconnect_account_mismatch when oid does not match (different Microsoft account)', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', expectedProviderAccountId: 'different-oid', expectedProviderTenantId: 'ms-tid-xyz' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });
    const mockDb = makeMockDb({ insert: insertMock });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('error=reconnect_account_mismatch');
    expect(mockDb.transaction).not.toHaveBeenCalled();

    // Audit event fired for the rejected mismatch (fire-and-forget; wait a tick)
    await Promise.resolve();
    expect(insertMock).toHaveBeenCalled();
    const valuesArg = (insertValuesMock.mock.calls as unknown as [{ eventType: string; userId: string; externalSystem: string | null; metadata: unknown }][])[0]?.[0];
    expect(valuesArg?.eventType).toBe('oauth_reconnect_mismatch');
    expect(valuesArg?.userId).toBe('user-123');
    expect(valuesArg?.externalSystem).toBe('microsoft');
    // Must NOT log the raw provider identity (oid)
    expect(JSON.stringify(valuesArg)).not.toContain('different-oid');
  });

  it('redirects to ?error=reconnect_account_mismatch when oid matches but tid does not (different tenant)', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', expectedProviderAccountId: 'ms-oid-abc', expectedProviderTenantId: 'different-tid' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('error=reconnect_account_mismatch');
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('proceeds as before when no expected identity is present in the state (regression)', async () => {
    const txMock = makeTxMock(null);
    const mockDb = makeMockDb({
      transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      _txMock: txMock,
    });
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=microsoft');
  });
});

describe('DELETE /v1/accounts/:accountId', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('deletes account and associated data in cascade order, returns 204', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
    // Cascade: event_links → sync_mappings → calendars → accounts
    expect(mockDb.delete).toHaveBeenCalledTimes(4);
  });

  it('calls removeUserSync when user has no remaining sync mappings', async () => {
    const { removeUserSync } = await import('@calcloak/engine/sync/queue');
    // First select returns the account; second (remaining mappings check) returns empty
    const whereResult = vi.fn()
      .mockResolvedValueOnce([accountRow]) // account lookup
      .mockResolvedValue([]); // remaining mappings = none
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
    expect(vi.mocked(removeUserSync)).toHaveBeenCalled();
  });

  it('does not call removeUserSync when user still has sync mappings', async () => {
    const { removeUserSync } = await import('@calcloak/engine/sync/queue');
    vi.mocked(removeUserSync).mockClear();
    // Default mock returns [accountRow] for all selects — so remaining mappings is non-empty
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
    expect(vi.mocked(removeUserSync)).not.toHaveBeenCalled();
  });

  it('calls removeUserSync when only remaining mapping is soft-deleted (orphan scheduler fix)', async () => {
    const { removeUserSync } = await import('@calcloak/engine/sync/queue');
    vi.mocked(removeUserSync).mockClear();
    // Account lookup returns the account; remaining mappings returns empty because the
    // isNull(syncMappings.deletedAt) filter excludes the soft-deleted mapping.
    const whereResult = vi.fn()
      .mockResolvedValueOnce([accountRow]) // account ownership check
      .mockResolvedValue([]); // remainingMappings — soft-deleted mapping excluded
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
    expect(vi.mocked(removeUserSync)).toHaveBeenCalled();

    // Prove the remainingMappings SELECT filters soft-deleted rows.
    // Two .where() calls must reference deleted_at: (1) the ownership check and
    // (2) the remainingMappings select. If the fix is absent, only 1 call has it.
    const whereCalls = whereResult.mock.calls as unknown as [unknown][];
    const isNullCount = whereCalls.filter(([arg]) => hasIsNullOnColumn(arg, 'deleted_at')).length;
    expect(isNullCount).toBeGreaterThanOrEqual(2);

    // Negative control: an or(inArray, inArray) has no isNull(deleted_at).
    const noDeletedAtPredicate = or(
      inArray(syncMappingsTable.sourceCalendarId, ['x']),
      inArray(syncMappingsTable.destinationCalendarId, ['x']),
    );
    expect(hasIsNullOnColumn(noDeletedAtPredicate, 'deleted_at')).toBe(false);

    // Positive control: and(isNull(deletedAt), or(...)) is detected correctly.
    const withDeletedAtPredicate = and(
      isNull(syncMappingsTable.deletedAt),
      or(
        inArray(syncMappingsTable.sourceCalendarId, ['x']),
        inArray(syncMappingsTable.destinationCalendarId, ['x']),
      ),
    );
    expect(hasIsNullOnColumn(withDeletedAtPredicate, 'deleted_at')).toBe(true);
  });

  it('returns 403 if account belongs to a different user', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ ...accountRow, userId: 'other-user' }]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 404 if account does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/nonexistent', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1', {
      method: 'DELETE',
    });

    expect(res.status).toBe(401);
  });
});

describe('POST /v1/accounts/:accountId/cleanup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 202 and enqueues a cleanup-account job when user owns the account', async () => {
    const { enqueueCleanupAccount } = await import('@calcloak/engine/sync/queue');
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    const body = await res.json() as { message: string };
    expect(typeof body.message).toBe('string');
    expect(vi.mocked(enqueueCleanupAccount)).toHaveBeenCalledWith(expect.anything(), 'account-1', 'user-123');
  });

  it('returns 404 when account does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/nonexistent/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 403 when account belongs to a different user', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ ...accountRow, userId: 'other-user' }]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });

  // W2 — ownership-check SELECT must not pull accessToken/refreshToken into heap
  it('ownership check works with narrowed projection: correct user → 202, wrong user → 403, missing → 404 (W2)', async () => {
    // 202 — correct user, narrowed projection (id, userId only)
    const narrowedRow = { id: 'account-1', userId: 'user-123' };
    const mockDbOwner = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([narrowedRow]),
        }),
      }),
    });
    const appOwner = await makeApp(mockDbOwner);
    const resOwner = await appOwner.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });
    expect(resOwner.status).toBe(202);

    // 403 — wrong user
    const mockDbWrong = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: 'account-1', userId: 'other-user' }]),
        }),
      }),
    });
    const appWrong = await makeApp(mockDbWrong);
    const resWrong = await appWrong.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });
    expect(resWrong.status).toBe(403);

    // 404 — missing account
    const mockDbMissing = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const appMissing = await makeApp(mockDbMissing);
    const resMissing = await appMissing.request('/v1/accounts/nonexistent/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });
    expect(resMissing.status).toBe(404);
  });
});

describe('POST /v1/accounts/:accountId/refresh-calendars', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    mockEnqueueCalendarRefresh.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 202 and enqueues calendar-refresh job when user owns the account', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/refresh-calendars', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Calendar refresh queued.');
    expect(mockEnqueueCalendarRefresh).toHaveBeenCalledOnce();
    const calls = mockEnqueueCalendarRefresh.mock.calls as unknown as [[unknown, string]];
    expect(calls[0]?.[1]).toBe('account-1');
  });

  it('does not call enqueueCalendarRefresh and returns 404 when account does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/nonexistent/refresh-calendars', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(mockEnqueueCalendarRefresh).not.toHaveBeenCalled();
  });

  it('does not call enqueueCalendarRefresh and returns 403 when account belongs to a different user', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ ...accountRow, userId: 'other-user' }]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/refresh-calendars', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(mockEnqueueCalendarRefresh).not.toHaveBeenCalled();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/refresh-calendars', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });
});

// ─── Contract tests: GET /v1/accounts response shape ──────────────────────

describe('GET /v1/accounts — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches AccountResponse shape with string fields', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: makeWhereResult([accountPublicRow]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as AccountResponse[];
    expect(Array.isArray(body)).toBe(true);
    const account = body[0];
    expect(account).toBeDefined();
    expect(typeof account?.id).toBe('string');
    expect(typeof account?.provider).toBe('string');
    expect(typeof account?.email).toBe('string');
    expect(typeof account?.status).toBe('string');
    expect(typeof account?.createdAt).toBe('string');
    expect(typeof account?.calendarCount).toBe('number');
  });
});

describe('GET /v1/accounts/connect/google issues jti and stores nonce', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls setJti on the SignJWT builder with a UUID', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockSignInstance.setJti).toHaveBeenCalledOnce();
    const jtiArg = (mockSignInstance.setJti.mock.calls as unknown as [string][])[0]?.[0];
    // UUID format: 8-4-4-4-12 hex characters
    expect(jtiArg).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('stores oauth-state:<jti> in Redis with TTL >= 720 seconds (12 min)', async () => {
    const { SignJWT } = await import('jose');
    let capturedJti = '';
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockImplementation((jti: string) => {
        capturedJti = jti;
        return mockSignInstance;
      }),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/google', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockRedisSet).toHaveBeenCalledOnce();
    const setCalls = mockRedisSet.mock.calls as unknown as [string, string, string, number][];
    const [key, , exArg, ttl] = setCalls[0] ?? [];
    expect(key).toBe(`oauth-state:${capturedJti}`);
    // EX flag
    expect(exArg).toBe('EX');
    // TTL >= 720 seconds (12 minutes)
    expect(Number(ttl)).toBeGreaterThanOrEqual(720);
  });
});

describe('GET /v1/accounts/connect/google/callback nonce consumption', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('consumes the nonce by calling DEL on oauth-state:<jti> and proceeds when count=1', async () => {
    mockRedisDel.mockResolvedValue(1);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(mockRedisDel).toHaveBeenCalledOnce();
    const delCalls = mockRedisDel.mock.calls as unknown as [string][];
    expect(delCalls[0]?.[0]).toBe('oauth-state:mock-jti-value');
  });

  it('returns 400 VALIDATION_ERROR when DEL returns 0 (nonce already consumed)', async () => {
    mockRedisDel.mockResolvedValue(0);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /v1/accounts/connect/microsoft issues jti and stores nonce', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls setJti on the SignJWT builder with a UUID', async () => {
    const { SignJWT } = await import('jose');
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockReturnThis(),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/microsoft', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockSignInstance.setJti).toHaveBeenCalledOnce();
    const jtiArg = (mockSignInstance.setJti.mock.calls as unknown as [string][])[0]?.[0];
    expect(jtiArg).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('stores oauth-state:<jti> in Redis with TTL >= 720 seconds (12 min)', async () => {
    const { SignJWT } = await import('jose');
    let capturedJti = '';
    const mockSignInstance = {
      setProtectedHeader: vi.fn().mockReturnThis(),
      setIssuedAt: vi.fn().mockReturnThis(),
      setExpirationTime: vi.fn().mockReturnThis(),
      setJti: vi.fn().mockImplementation((jti: string) => {
        capturedJti = jti;
        return mockSignInstance;
      }),
      sign: vi.fn().mockResolvedValue('signed-state-jwt'),
    };
    vi.mocked(SignJWT).mockImplementationOnce(() => mockSignInstance as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/accounts/connect/microsoft', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockRedisSet).toHaveBeenCalledOnce();
    const setCalls = mockRedisSet.mock.calls as unknown as [string, string, string, number][];
    const [key, , exArg, ttl] = setCalls[0] ?? [];
    expect(key).toBe(`oauth-state:${capturedJti}`);
    expect(exArg).toBe('EX');
    expect(Number(ttl)).toBeGreaterThanOrEqual(720);
  });
});

describe('GET /v1/accounts/connect/microsoft/callback nonce consumption', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('consumes the nonce by calling DEL on oauth-state:<jti> and proceeds when count=1', async () => {
    mockRedisDel.mockResolvedValue(1);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    expect(mockRedisDel).toHaveBeenCalledOnce();
    const delCalls = mockRedisDel.mock.calls as unknown as [string][];
    expect(delCalls[0]?.[0]).toBe('oauth-state:mock-jti-value');
  });

  it('returns 400 VALIDATION_ERROR when DEL returns 0 (nonce already consumed)', async () => {
    mockRedisDel.mockResolvedValue(0);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('W1 — OAuth state nonce bypass: Google callback rejects JWT without jti', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 400 VALIDATION_ERROR with replay message when state JWT has no jti claim', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=no-jti-state',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('OAuth state has already been used or has expired');
  });

  it('does not call redis DEL when state JWT has no jti claim', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=no-jti-state',
    );

    expect(mockRedisDel).not.toHaveBeenCalled();
  });
});

describe('W1 — OAuth state nonce bypass: Microsoft callback rejects JWT without jti', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns 400 VALIDATION_ERROR with replay message when state JWT has no jti claim', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=auth-code&state=no-jti-state',
    );

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('OAuth state has already been used or has expired');
  });

  it('does not call redis DEL when state JWT has no jti claim', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=auth-code&state=no-jti-state',
    );

    expect(mockRedisDel).not.toHaveBeenCalled();
  });
});

// ─── Soft-delete behavior ─────────────────────────────────────────────────

describe('POST /v1/accounts/:accountId/cleanup — soft-delete', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls db.update with deletedAt before returning 202', async () => {
    const mockUpdate = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const mockDb = makeMockDb({
      update: mockUpdate,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    expect(mockUpdate).toHaveBeenCalled();
    const setCall = (mockUpdate.mock.results as unknown as { value: { set: ReturnType<typeof vi.fn> } }[])[0];
    const setCalled = setCall?.value?.set;
    expect(setCalled).toBeDefined();
    const setArg = (setCalled?.mock.calls as unknown as [{ deletedAt: string }][])[0]?.[0];
    expect(setArg?.deletedAt).toBeDefined();
    expect(typeof setArg?.deletedAt).toBe('string');
  });

  it('returns 404 when account ownership lookup returns empty (soft-deleted account filtered by isNull)', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });
});

// ─── Regression tests ─────────────────────────────────────────────────
// Verify that the DELETE /v1/accounts/:accountId ownership check uses
// isNull(accounts.deletedAt) so soft-deleted accounts are not visible (A.*).

describe('DELETE /v1/accounts/:accountId returns 404 for soft-deleted account (A.*)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 404 when the ownership query returns empty (isNull(deletedAt) filter applied)', async () => {
    // The ownership lookup now includes isNull(accounts.deletedAt).
    // A soft-deleted account produces no rows → 404, not 403 or 204.
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/account-soft-deleted', {
      method: 'DELETE',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

describe('getWebBaseUrl — uses WEB_BASE_URL env var (no localhost fallback)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('OAuth callback redirect uses the WEB_BASE_URL env value', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    expect(location).toContain('https://app.example.com');
    expect(location).not.toContain('localhost:5173');
  });

  it('OAuth callback returns 500 when WEB_BASE_URL is absent at request time', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);
    // Override WEB_BASE_URL after the module is imported — getWebBaseUrl() reads it at call time
    vi.stubEnv('WEB_BASE_URL', undefined as unknown as string);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?error=access_denied',
    );

    expect(res.status).toBe(500);
  });
});

// ─── Sentry capture on OAuth failures ─────────────────────────────────

describe('Sentry.captureException on Google OAuth failures', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockSentryCaptureException.mockClear();
    mockLoggerError.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls logger.error and Sentry.captureException when getToken throws', async () => {
    const { OAuth2Client } = await import('google-auth-library');
    vi.mocked(OAuth2Client).mockImplementationOnce(() => ({
      generateAuthUrl: vi.fn(),
      getToken: vi.fn().mockRejectedValue(new Error('token exchange error')),
      setCredentials: vi.fn(),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(mockLoggerError).toHaveBeenCalledOnce();
    expect(mockSentryCaptureException).toHaveBeenCalledOnce();
    const sentryCall = (mockSentryCaptureException.mock.calls as unknown as [Error, { tags: { provider: string } }][])[0];
    expect(sentryCall?.[1]?.tags?.provider).toBe('google');
  });

  it('calls logger.error and Sentry.captureException when userinfo fetch throws', async () => {
    const { google } = await import('googleapis');
    vi.mocked(google.oauth2).mockReturnValueOnce({
      userinfo: {
        get: vi.fn().mockRejectedValue(new Error('userinfo error')),
      },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(mockLoggerError).toHaveBeenCalledOnce();
    expect(mockSentryCaptureException).toHaveBeenCalledOnce();
    const sentryCall = (mockSentryCaptureException.mock.calls as unknown as [Error, { tags: { provider: string } }][])[0];
    expect(sentryCall?.[1]?.tags?.provider).toBe('google');
  });

  it('calls logger.error and Sentry.captureException when calendar list fetch throws', async () => {
    const { google } = await import('googleapis');
    vi.mocked(google.calendar).mockReturnValueOnce({
      calendarList: {
        list: vi.fn().mockRejectedValue(new Error('calendar list error')),
      },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(mockLoggerError).toHaveBeenCalledOnce();
    expect(mockSentryCaptureException).toHaveBeenCalledOnce();
    const sentryCall = (mockSentryCaptureException.mock.calls as unknown as [Error, { tags: { provider: string } }][])[0];
    expect(sentryCall?.[1]?.tags?.provider).toBe('google');
  });
});

describe('Sentry.captureException on Microsoft OAuth failures', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
    mockSentryCaptureException.mockClear();
    mockLoggerError.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('calls logger.error and Sentry.captureException when acquireTokenByCode throws', async () => {
    const msal = await import('@azure/msal-node');
    vi.mocked(msal.ConfidentialClientApplication).mockImplementationOnce(() => ({
      getAuthCodeUrl: vi.fn(),
      acquireTokenByCode: vi.fn().mockRejectedValue(new Error('msal token error')),
      getTokenCache: vi.fn().mockReturnValue({ serialize: vi.fn().mockReturnValue('{}') }),
    } as never));

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=signed-state-jwt',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toContain('error=oauth_failed');
    expect(mockLoggerError).toHaveBeenCalledOnce();
    expect(mockSentryCaptureException).toHaveBeenCalledOnce();
    const sentryCall = (mockSentryCaptureException.mock.calls as unknown as [Error, { tags: { provider: string } }][])[0];
    expect(sentryCall?.[1]?.tags?.provider).toBe('microsoft');
  });
});

// ─── W3: redirectPath allowlist re-validation in callbacks ───────────────────
// Proves the ALLOWED_REDIRECT_PATHS.includes() guard in both callbacks.
// If that guard were removed, these tests would fail because the tampered path
// would appear in the Location header instead of '/accounts'.

describe('W3 — Google callback: tampered redirectPath falls back to /accounts', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('redirects to /accounts (not the tampered path) when state JWT contains a disallowed redirectPath', async () => {
    // Simulate an attacker who forged a JWT with redirectPath='/evil'.
    // The callback must ignore it and fall back to '/accounts'.
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', redirectPath: '/evil' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=tampered-state',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    // Must NOT contain the tampered path
    expect(location).not.toContain('/evil');
    // Must use the safe default
    expect(location).toContain('/accounts');
    expect(location).toContain('connected=google');
  });

  it('redirects to /accounts (not /dashboard) when redirectPath is a plausible but unlisted path', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', redirectPath: '/dashboard' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=tampered-state',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).not.toContain('/dashboard');
    expect(location).toContain('/accounts');
  });

  it('still uses a valid allowed redirectPath from the state JWT without falling back', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', redirectPath: '/setup/accounts' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/google/callback?code=auth-code&state=allowed-state',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).toContain('/setup/accounts');
    expect(location).toContain('connected=google');
  });
});

describe('W3 — Microsoft callback: tampered redirectPath falls back to /accounts', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        'value': [{ id: 'ms-cal-1', name: 'My Calendar', canEdit: true }],
        '@odata.nextLink': undefined,
      }),
    }));
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('redirects to /accounts (not the tampered path) when state JWT contains a disallowed redirectPath', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', redirectPath: '/evil' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=tampered-state',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).not.toContain('/evil');
    expect(location).toContain('/accounts');
    expect(location).toContain('connected=microsoft');
  });

  it('redirects to /accounts (not /dashboard) when redirectPath is a plausible but unlisted path', async () => {
    const { jwtVerify } = await import('jose');
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { userId: 'user-123', purpose: 'oauth-state', jti: 'mock-jti-value', redirectPath: '/dashboard' },
      protectedHeader: { alg: 'HS256' },
    } as never);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app,
      '/v1/accounts/connect/microsoft/callback?code=ms-auth-code&state=tampered-state',
    );

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).not.toContain('/dashboard');
    expect(location).toContain('/accounts');
  });
});

describe('A.8 — OAuth connect is bound to the user who started it', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockRedisDel.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('the public callback only parks code + state and sends the browser back to the web app', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.origin).toBe('https://app.example.com');
    const pending = location.searchParams.get('pending');
    expect(pending).toMatch(/^[0-9a-f-]{36}$/);
    const setCalls = mockRedisSet.mock.calls as unknown as [string, string, string, number][];
    const parked = setCalls.find(call => call[0] === `oauth-pending:${pending}`);
    expect(parked).toBeDefined();
    expect(JSON.parse(parked![1])).toEqual({ provider: 'google', code: 'auth-code', state: 'signed-state-jwt' });
    expect(parked![2]).toBe('EX');
    expect(Number(parked![3])).toBeLessThanOrEqual(600);
    // Nothing is exchanged or stored until the signed-in user finishes the flow.
    expect(mockRedisDel).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('same user: the connection completes', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected=google');
  });

  it.each(['google', 'microsoft'])('different signed-in user (%s): rejected, nothing stored', async (provider) => {
    const { verifyAccessToken } = await import('../auth/jwt.js');
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);
    // State says user-123 started the flow; the browser finishing it belongs to someone else.
    vi.mocked(verifyAccessToken).mockResolvedValueOnce({ userId: 'other-user-999', role: 'user' });

    const res = await runCallback(app, `/v1/accounts/connect/${provider}/callback?code=auth-code&state=signed-state-jwt`);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('error=oauth_session_mismatch');
    expect(mockDb.transaction).not.toHaveBeenCalled();
    // The state is burned, so the starter can't reuse it either.
    expect(mockRedisDel).toHaveBeenCalledWith('oauth-state:mock-jti-value');
  });

  it('no session: rejected with 401', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt', { token: null });

    expect(res.status).toBe(401);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('replay: a parked callback can be finished only once', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);
    const parked = await app.request('/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');
    const pending = new URL(parked.headers.get('location') ?? '').searchParams.get('pending');
    // First finish consumes it (GETDEL); simulate Redis forgetting the key afterwards.
    mockRedisGetdel.mockImplementationOnce((key: string) => {
      const calls = mockRedisSet.mock.calls as unknown as [string, string][];
      return Promise.resolve(calls.find(call => call[0] === key)?.[1] ?? null);
    }).mockResolvedValueOnce(null);
    const finish = () => app.request('/v1/accounts/connect/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ pending }),
    });

    const first = await finish();
    const second = await finish();

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
  });

  it('replay: re-sending the same callback is rejected once the state is used', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);
    mockRedisDel.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const first = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');
    const second = await runCallback(app, '/v1/accounts/connect/google/callback?code=auth-code&state=signed-state-jwt');

    expect(first.status).toBe(302);
    expect(second.status).toBe(400);
  });

  it('rejects a malformed pending id', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/accounts/connect/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ pending: '../../etc' }),
    });

    expect(res.status).toBe(400);
  });
});
