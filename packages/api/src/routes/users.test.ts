import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UserResponse } from '@calcloak/shared/types';

vi.mock('../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// checkRedisRateLimit defaults to allowed; individual tests override for 429 coverage.
const mockCheckRedisRateLimit = vi.fn().mockResolvedValue(true);
vi.mock('../middleware/rateLimit.js', () => ({
  checkRedisRateLimit: (...args: unknown[]): Promise<boolean> => mockCheckRedisRateLimit(...args) as Promise<boolean>,
  createRateLimiter: vi.fn().mockReturnValue((_c: unknown, next: () => Promise<void>) => next()),
}));
vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn().mockReturnValue({}),
}));
vi.mock('../lib/redis.js', () => ({
  requireRedisUrl: vi.fn().mockReturnValue('redis://localhost:6379'),
}));
// requireActive is tested separately — pass through in user-route tests
vi.mock('../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

const mockEnqueueCleanupAccount = vi.fn().mockResolvedValue(undefined);
vi.mock('@calcloak/engine/sync/queue', () => ({
  getCleanupAccountQueue: vi.fn().mockReturnValue({}),
  enqueueCleanupAccount: (...args: unknown[]): Promise<void> => mockEnqueueCleanupAccount(...args) as Promise<void>,
}));
const mockFinalizeUserDeletion = vi.fn().mockResolvedValue(true);
vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    finalizeUserDeletion: (...args: unknown[]): Promise<boolean> => mockFinalizeUserDeletion(...args) as Promise<boolean>,
  }),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);
// Any string — verifyAccessToken is mocked to always succeed
const FAKE_TOKEN = 'Bearer fake-valid-token';

const userRow = {
  id: 'user-123',
  email: 'test@example.com',
  displayName: 'Test User',
  passwordHash: 'hashed-password',
  role: 'user',
  locale: null as string | null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeMockDb(overrides: Record<string, unknown> = {}) {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([userRow]),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([userRow]),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...userRow, displayName: 'Updated Name' }]),
        }),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    ...overrides,
  };
}

async function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  const { usersRouter } = await import('./users.js');

  const app = new Hono<{
    Variables: { db: typeof mockDb; user: { userId: string; role: string } };
  }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/users', usersRouter);
  return app;
}

describe('GET /v1/users/me', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns user profile when authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      id: string;
      email: string;
      displayName: string | null;
      role: string;
      createdAt: string;
      locale: string | null;
    };
    expect(body.id).toBe('user-123');
    expect(body.email).toBe('test@example.com');
    expect(body.displayName).toBe('Test User');
    expect(body.role).toBe('user');
    expect(typeof body.createdAt).toBe('string');
    expect('locale' in body).toBe(true);
  });

  it('does not include passwordHash in response', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      headers: { Authorization: FAKE_TOKEN },
    });
    const body = await res.json() as Record<string, unknown>;
    expect(body['passwordHash']).toBeUndefined();
    expect(body['password_hash']).toBeUndefined();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me');

    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 404 when user is not found in db', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

describe('PATCH /v1/users/me', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('updates displayName and returns updated profile', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ displayName: 'Updated Name' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { displayName: string };
    expect(body.displayName).toBe('Updated Name');
  });

  it('accepts null for displayName and clears it', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...userRow, displayName: null }]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ displayName: null }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { displayName: string | null };
    expect(body.displayName).toBeNull();
  });

  it('returns 400 if no valid field is provided', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'New Name' }),
    });

    expect(res.status).toBe(401);
  });

  it('returns 404 when user not found in db', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ displayName: 'New Name' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('updates locale to pt-BR and returns it in response', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...userRow, locale: 'pt-BR' }]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ locale: 'pt-BR' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { locale: string | null };
    expect(body.locale).toBe('pt-BR');
  });

  it('updates locale to en-US and returns it in response', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...userRow, locale: 'en-US' }]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ locale: 'en-US' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { locale: string | null };
    expect(body.locale).toBe('en-US');
  });

  it('returns 422 when locale is unsupported', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ locale: 'fr-FR' }),
    });

    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('locale must be one of: en-US, pt-BR');
  });

  it('accepts null for locale and clears it', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...userRow, locale: null }]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ locale: null }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { locale: string | null };
    expect(body.locale).toBeNull();
  });

  it('does not touch locale when only displayName is patched', async () => {
    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...userRow, displayName: 'Updated Name', locale: 'pt-BR' }]),
      }),
    });
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({ set: setMock }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ displayName: 'Updated Name' }),
    });

    expect(res.status).toBe(200);
    const setArg = (setMock.mock.calls as unknown as [Record<string, unknown>][][])[0]?.[0];
    expect(setArg).toBeDefined();
    expect('locale' in (setArg ?? {})).toBe(false);
  });

  it('does not touch displayName when only locale is patched', async () => {
    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...userRow, locale: 'pt-BR' }]),
      }),
    });
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({ set: setMock }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ locale: 'pt-BR' }),
    });

    expect(res.status).toBe(200);
    const setArg = (setMock.mock.calls as unknown as [Record<string, unknown>][][])[0]?.[0];
    expect(setArg).toBeDefined();
    expect('displayName' in (setArg ?? {})).toBe(false);
  });
});

// Fake DB for the deletion flow: records writes per table so tests can assert on them.
async function makeDeletionDb(opts: { status: string | null; accountIds: string[] }) {
  const schema = await import('@calcloak/shared/schema');
  const tableName = (t: unknown): string =>
    t === schema.users ? 'users' : t === schema.accounts ? 'accounts' : t === schema.sessions ? 'sessions' : t === schema.syncMappings ? 'sync_mappings' : t === schema.calendars ? 'calendars' : 'other';
  const updates: { table: string; set: Record<string, unknown> }[] = [];
  const deletes: string[] = [];
  let status = opts.status;

  const db = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => Promise.resolve(
          tableName(table) === 'users'
            ? (status === null ? [] : [{ status }])
            : opts.accountIds.map(id => ({ id })),
        )),
        innerJoin: vi.fn(() => ({ where: vi.fn(() => ({})) })),
      })),
    })),
    insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({
      update: vi.fn((table: unknown) => ({
        set: vi.fn((set: Record<string, unknown>) => {
          updates.push({ table: tableName(table), set });
          const transitioned = tableName(table) === 'users' && status === 'active';
          if (transitioned) {
            status = 'deleting';
          }
          const result = { returning: vi.fn().mockResolvedValue(transitioned ? [{ id: 'user-123' }] : []) };
          return { where: vi.fn(() => ({ ...result, then: (resolve: (v: unknown) => void) => resolve(undefined) })) };
        }),
      })),
      delete: vi.fn((table: unknown) => {
        deletes.push(tableName(table));
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    })),
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
  };
  return { db, updates, deletes };
}

describe('DELETE /v1/users/me', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockEnqueueCleanupAccount.mockClear();
    mockFinalizeUserDeletion.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function deleteMe(db: unknown): Promise<Response> {
    const app = await makeApp(db as ReturnType<typeof makeMockDb>);
    return app.request('/v1/users/me', { method: 'DELETE', headers: { Authorization: FAKE_TOKEN } });
  }

  it('marks the user deleting, pauses sync, signs out, and enqueues the account cleanup for every account', async () => {
    const { db, updates, deletes } = await makeDeletionDb({ status: 'active', accountIds: ['acc-1', 'acc-2'] });

    const res = await deleteMe(db);

    expect(res.status).toBe(202);
    expect(updates).toContainEqual({ table: 'users', set: expect.objectContaining({ status: 'deleting' }) as unknown });
    expect(updates).toContainEqual({ table: 'sync_mappings', set: expect.objectContaining({ pausedReason: 'user' }) as unknown });
    expect(deletes).toEqual(['sessions']);
    expect(mockEnqueueCleanupAccount).toHaveBeenCalledTimes(2);
    expect(mockEnqueueCleanupAccount).toHaveBeenCalledWith(expect.anything(), 'acc-1', 'user-123');
    expect(mockEnqueueCleanupAccount).toHaveBeenCalledWith(expect.anything(), 'acc-2', 'user-123');
    // Accounts and the user row are removed by the engine after the blocks are gone, not here.
    expect(db.delete).not.toHaveBeenCalled();
    expect(mockFinalizeUserDeletion).not.toHaveBeenCalled();
  });

  it('deletes the user immediately when there are no connected accounts', async () => {
    const { db } = await makeDeletionDb({ status: 'active', accountIds: [] });

    const res = await deleteMe(db);

    expect(res.status).toBe(204);
    expect(mockFinalizeUserDeletion).toHaveBeenCalledWith('user-123');
    expect(mockEnqueueCleanupAccount).not.toHaveBeenCalled();
  });

  it('is safe to retry while deletion is in progress: 202 again and cleanup re-enqueued', async () => {
    const { db } = await makeDeletionDb({ status: 'deleting', accountIds: ['acc-1'] });

    const res = await deleteMe(db);

    expect(res.status).toBe(202);
    expect(mockEnqueueCleanupAccount).toHaveBeenCalledWith(expect.anything(), 'acc-1', 'user-123');
  });

  it('returns 204 without writing anything when the user is already gone', async () => {
    const { db, updates, deletes } = await makeDeletionDb({ status: null, accountIds: [] });

    const res = await deleteMe(db);

    expect(res.status).toBe(204);
    expect(updates).toEqual([]);
    expect(deletes).toEqual([]);
    expect(mockEnqueueCleanupAccount).not.toHaveBeenCalled();
  });

  it('rejects users that are not active (e.g. pending invite) with 403', async () => {
    const { db, updates } = await makeDeletionDb({ status: 'pending_invite', accountIds: [] });

    const res = await deleteMe(db);

    expect(res.status).toBe(403);
    expect(updates).toEqual([]);
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'DELETE',
    });

    expect(res.status).toBe(401);
  });
});

// ─── Contract tests: response shapes ──────────────────────────────────────

describe('GET /v1/users/me — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches UserResponse shape', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as UserResponse;
    expect(typeof body.id).toBe('string');
    expect(typeof body.email).toBe('string');
    expect(body.displayName === null || typeof body.displayName === 'string').toBe(true);
    expect(body.locale === null || typeof body.locale === 'string').toBe(true);
    expect(typeof body.role).toBe('string');
    expect(typeof body.createdAt).toBe('string');
  });
});

describe('PATCH /v1/users/me — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches UserResponse shape and does not include updatedAt', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': FAKE_TOKEN },
      body: JSON.stringify({ displayName: 'Updated Name' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as UserResponse;
    expect(typeof body.id).toBe('string');
    expect(typeof body.email).toBe('string');
    expect(body.displayName === null || typeof body.displayName === 'string').toBe(true);
    expect(body.locale === null || typeof body.locale === 'string').toBe(true);
    expect(typeof body.role).toBe('string');
    expect(typeof body.createdAt).toBe('string');
    expect('updatedAt' in body).toBe(false);
  });
});

// ─── GET /v1/users/me/export ───────────────────────────────────────────────

// Walks Drizzle SQL AST (queryChunks only) to find a column reference by name.
// Used to verify WHERE predicates reference the expected column without evaluating
// the actual SQL — matches pattern from syncMappings.test.ts.
function whereReferencesColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    if (typeof n['name'] === 'string' && n['name'] === columnName) {
      return true;
    }
    const chunks = n['queryChunks'];
    if (Array.isArray(chunks)) {
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  return false;
}

const exportUserRow = {
  id: 'user-123',
  email: 'test@example.com',
  displayName: 'Test User',
  locale: null as string | null,
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  // secret columns — must be stripped by the export projection
  passwordHash: 'hashed-pw',
  featureFlags: { betaFeature: true },
};

const exportAccountRow = {
  id: 'acct-1',
  provider: 'google',
  providerAccountId: 'gid-1',
  providerTenantId: 'tenant-1',
  email: 'test@gmail.com',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null as string | null,
  // secret columns — must be stripped by the export projection
  accessToken: 'enc-access-token',
  refreshToken: 'enc-refresh-token',
  tokenExpiry: 123,
};

const exportCalendarRow = {
  id: 'cal-1',
  accountId: 'acct-1',
  externalId: 'ext-1',
  name: 'My Calendar',
  accessRole: 'owner',
  isWritable: true,
  calendarKind: 'primary',
  lastSyncedAt: null as string | null,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null as string | null,
  // secret columns — must be stripped by the export projection
  syncToken: 'goog-sync-abc',
  pollPageToken: 'page-cursor',
  consecutiveListFailures: 0,
  consecutive403Failures: 0,
};

const exportMappingRow = {
  id: 'map-1',
  name: 'My Mapping',
  sourceCalendarId: 'cal-1',
  destinationCalendarId: 'cal-2',
  bidirectional: false,
  busyBlockType: 'default',
  pausedAt: null as string | null,
  pausedReason: null as string | null,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null as string | null,
  // secret columns — must be stripped by the export projection
  reverseSyncToken: 'rev-sync-xyz',
  safetyOverride: false,
};

const exportEventLinkRow = {
  id: 'el-1',
  syncMappingId: 'map-1',
  sourceEventId: 'src-evt-1',
  destinationEventId: 'dst-evt-1',
  sourceStart: '2026-02-01T09:00:00.000Z',
  sourceEnd: '2026-02-01T10:00:00.000Z',
  sourceStatus: 'confirmed',
  recurringEventId: null as string | null,
  direction: 'forward',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const exportSyncHistoryRow = {
  id: 'sh-1',
  syncMappingId: 'map-1',
  direction: 'forward',
  trigger: 'webhook',
  eventsProcessed: 1,
  eventsCreated: 1,
  eventsUpdated: 0,
  eventsDeleted: 0,
  outcome: 'success',
  errorSummary: null as string | null,
  startedAt: new Date('2026-01-01T00:00:00.000Z'),
  completedAt: new Date('2026-01-01T00:00:01.000Z'),
};

const exportNotificationRow = {
  id: 'notif-1',
  severity: 'info',
  title: 'Hello',
  description: 'Test notification',
  actionLabel: null as string | null,
  actionUrl: null as string | null,
  params: null as string | null,
  readAt: null as Date | null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

const exportSessionRow = {
  id: 'sess-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
};

// The export handler calls select() 8 times in order:
//   1. users, 2. accounts, 3. calendars, 4. syncMappings,
//   5. eventLinks, 6. syncHistory, 7. notifications, 8. sessions
function makeExportMockDb(overrides: Record<string, unknown> = {}) {
  const makeSelectChain = (result: unknown[]) => ({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(result),
    }),
  });

  const selectMock = vi.fn()
    .mockReturnValueOnce(makeSelectChain([exportUserRow]))
    .mockReturnValueOnce(makeSelectChain([exportAccountRow]))
    .mockReturnValueOnce(makeSelectChain([exportCalendarRow]))
    .mockReturnValueOnce(makeSelectChain([exportMappingRow]))
    .mockReturnValueOnce(makeSelectChain([exportEventLinkRow]))
    .mockReturnValueOnce(makeSelectChain([exportSyncHistoryRow]))
    .mockReturnValueOnce(makeSelectChain([exportNotificationRow]))
    .mockReturnValueOnce(makeSelectChain([exportSessionRow]));

  return {
    select: selectMock,
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    }),
    update: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  };
}

describe('GET /v1/users/me/export', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    mockCheckRedisRateLimit.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export');

    expect(res.status).toBe(401);
  });

  it('returns 200 with export payload for authenticated user', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(typeof body['exportedAt']).toBe('string');
    expect(body['user']).toBeDefined();
    expect(Array.isArray(body['accounts'])).toBe(true);
    expect(Array.isArray(body['calendars'])).toBe(true);
    expect(Array.isArray(body['syncMappings'])).toBe(true);
    expect(Array.isArray(body['eventLinks'])).toBe(true);
    expect(Array.isArray(body['syncHistory'])).toBe(true);
    expect(Array.isArray(body['notifications'])).toBe(true);
    expect(Array.isArray(body['sessions'])).toBe(true);
  });

  it('sets Content-Disposition attachment header', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const disposition = res.headers.get('Content-Disposition');
    expect(disposition).toMatch(/^attachment; filename="calcloak-data-export-user-123\.json"$/);
  });

  it('does not include secret columns in user profile', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const body = await res.json() as Record<string, unknown>;
    const user = body['user'] as Record<string, unknown>;
    expect(user['passwordHash']).toBeUndefined();
    expect(user['password_hash']).toBeUndefined();
  });

  it('does not include secret token columns in accounts', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const body = await res.json() as Record<string, unknown>;
    const accts = body['accounts'] as Record<string, unknown>[];
    expect(accts.length).toBeGreaterThan(0);
    const acct = accts[0] as Record<string, unknown>;
    expect(acct['accessToken']).toBeUndefined();
    expect(acct['access_token']).toBeUndefined();
    expect(acct['refreshToken']).toBeUndefined();
    expect(acct['refresh_token']).toBeUndefined();
    expect(acct['tokenExpiry']).toBeUndefined();
    expect(acct['token_expiry']).toBeUndefined();
  });

  it('does not include syncToken or reverseSyncToken in calendars/mappings', async () => {
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const body = await res.json() as Record<string, unknown>;
    const cals = body['calendars'] as Record<string, unknown>[];
    expect(cals.length).toBeGreaterThan(0);
    const cal = cals[0] as Record<string, unknown>;
    expect(cal['syncToken']).toBeUndefined();
    expect(cal['sync_token']).toBeUndefined();

    const mappings = body['syncMappings'] as Record<string, unknown>[];
    expect(mappings.length).toBeGreaterThan(0);
    const mapping = mappings[0] as Record<string, unknown>;
    expect(mapping['reverseSyncToken']).toBeUndefined();
    expect(mapping['reverse_sync_token']).toBeUndefined();
  });

  it('returns only the authenticated user data (scope isolation)', async () => {
    // Capture the WHERE argument passed to the accounts query and verify it
    // references user_id. This fails if the where(eq(accounts.userId, userId))
    // clause is removed — the mock-response approach alone would not catch that.
    let capturedAccountsWhere: unknown;
    const makeSelectChain = (result: unknown[], captureWhere?: (arg: unknown) => void) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation((whereArg: unknown) => {
          captureWhere?.(whereArg);
          return Promise.resolve(result);
        }),
      }),
    });
    const selectMock = vi.fn()
      .mockReturnValueOnce(makeSelectChain([exportUserRow]))
      .mockReturnValueOnce(makeSelectChain([exportAccountRow], (arg) => { capturedAccountsWhere = arg; }))
      .mockReturnValueOnce(makeSelectChain([exportCalendarRow]))
      .mockReturnValueOnce(makeSelectChain([exportMappingRow]))
      .mockReturnValueOnce(makeSelectChain([exportEventLinkRow]))
      .mockReturnValueOnce(makeSelectChain([exportSyncHistoryRow]))
      .mockReturnValueOnce(makeSelectChain([exportNotificationRow]))
      .mockReturnValueOnce(makeSelectChain([exportSessionRow]));

    const mockDb = {
      select: selectMock,
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
      update: vi.fn(),
      delete: vi.fn(),
    };
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    // The accounts WHERE clause must reference user_id — dropping it would fail this check
    expect(whereReferencesColumn(capturedAccountsWhere, 'user_id')).toBe(true);
  });

  it('writes a USER_DATA_EXPORTED audit event', async () => {
    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });

    const makeSelectChain = (result: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(result),
      }),
    });
    const selectMock = vi.fn()
      .mockReturnValueOnce(makeSelectChain([exportUserRow]))
      .mockReturnValueOnce(makeSelectChain([exportAccountRow]))
      .mockReturnValueOnce(makeSelectChain([exportCalendarRow]))
      .mockReturnValueOnce(makeSelectChain([exportMappingRow]))
      .mockReturnValueOnce(makeSelectChain([exportEventLinkRow]))
      .mockReturnValueOnce(makeSelectChain([exportSyncHistoryRow]))
      .mockReturnValueOnce(makeSelectChain([exportNotificationRow]))
      .mockReturnValueOnce(makeSelectChain([exportSessionRow]));

    const mockDb = {
      select: selectMock,
      insert: insertMock,
      update: vi.fn(),
      delete: vi.fn(),
    };
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    // Audit event is fired with void (fire-and-forget), wait a tick
    await Promise.resolve();
    expect(insertMock).toHaveBeenCalled();
    const insertArgs = (insertMock.mock.calls as unknown as unknown[][])[0];
    // insert is called with the auditEvents table
    expect(insertArgs).toBeDefined();
    const valuesArg = ((insertValuesMock.mock.calls as unknown as unknown[][])[0]?.[0]) as { eventType: string } | undefined;
    expect(valuesArg?.eventType).toBe('user_data_exported');
  });

  it('returns 404 when user is not found', async () => {
    const makeSelectChain = (result: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(result),
      }),
    });
    const mockDb = {
      select: vi.fn().mockReturnValueOnce(makeSelectChain([])),
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
      update: vi.fn(),
      delete: vi.fn(),
    };
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns empty arrays when user has no accounts', async () => {
    const makeSelectChain = (result: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(result),
      }),
    });
    // accounts query returns [] → calendars/mappings/links/history skipped
    const selectMock = vi.fn()
      .mockReturnValueOnce(makeSelectChain([exportUserRow])) // users
      .mockReturnValueOnce(makeSelectChain([])) // accounts (empty)
      .mockReturnValueOnce(makeSelectChain([])) // notifications
      .mockReturnValueOnce(makeSelectChain([])); // sessions

    const mockDb = {
      select: selectMock,
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
      update: vi.fn(),
      delete: vi.fn(),
    };
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['accounts']).toEqual([]);
    expect(body['calendars']).toEqual([]);
    expect(body['syncMappings']).toEqual([]);
    expect(body['eventLinks']).toEqual([]);
    expect(body['syncHistory']).toEqual([]);
  });

  it('returns 429 when per-user export rate limit is exceeded', async () => {
    mockCheckRedisRateLimit.mockResolvedValueOnce(false);
    const mockDb = makeExportMockDb();
    const app = await makeApp(mockDb as never);

    const res = await app.request('/v1/users/me/export', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(429);
    const body = await res.json() as { error: { code: string; status: number } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(res.headers.get('Retry-After')).toBe('60');
  });
});
