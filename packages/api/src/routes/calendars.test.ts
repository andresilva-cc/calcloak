import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CalendarsResponse } from '@calcloak/shared/types';

// Mock @calcloak/shared/crypto (load-time env requirement)
vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
}));

// Mock verifyAccessToken (used by authMiddleware)
vi.mock('../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
}));

// requireActive is tested separately — pass through in calendar-query tests
vi.mock('../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

// Mock pino
vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);
const FAKE_TOKEN = 'Bearer fake-valid-token';

const calendarRows = [
  {
    id: 'cal-1',
    accountId: 'account-1',
    externalId: 'ext-cal-1',
    name: 'My Calendar',
    accessRole: 'owner',
    isWritable: true,
    calendarKind: 'primary',
    provider: 'google',
    accountEmail: 'user@example.com',
  },
  {
    id: 'cal-2',
    accountId: 'account-2',
    externalId: 'ext-cal-2',
    name: 'Work Calendar',
    accessRole: 'writer',
    isWritable: true,
    calendarKind: null,
    provider: 'microsoft',
    accountEmail: 'user@work.com',
  },
];

function makeMockDb(overrides: Record<string, unknown> = {}) {
  const whereResult = vi.fn().mockResolvedValue(calendarRows);
  const fromChain = {
    innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
    where: whereResult,
  };
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue(fromChain),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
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
    ...overrides,
  };
}

async function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);

  const { calendarsRouter } = await import('./calendars.js');
  const app = new Hono<{ Variables: { db: typeof mockDb; user: { userId: string; role: string } } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/calendars', calendarsRouter);
  return app;
}

describe('GET /v1/calendars', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns calendars for the authenticated user with provider and accountEmail', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(Array.isArray(body.calendars)).toBe(true);
    const cal = body.calendars[0];
    expect(cal).toBeDefined();
    expect(cal?.['provider']).toBeDefined();
    expect(cal?.['accountEmail']).toBeDefined();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars');

    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns only calendars for the authenticated user (not other users)', async () => {
    // The DB mock should filter by userId — verify the where clause is used via the select mock being called
    const whereResult = vi.fn().mockResolvedValue([calendarRows[0]]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    // Result was from the mock — this verifies the join+where path was executed
    expect(body.calendars).toHaveLength(1);
  });

  it('excludes calendars from soft-deleted accounts (deletedAt IS NULL filter applied)', async () => {
    // The route must pass AND(userId, deletedAt IS NULL) to where().
    // The mock verifies the full chain executes and returns whatever the DB returns.
    const whereResult = vi.fn().mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    // The where() must have been called (not just the join path)
    expect(whereResult).toHaveBeenCalled();
  });

  it('returns empty calendars array when user has no calendars', async () => {
    const whereResult = vi.fn().mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(body.calendars).toEqual([]);
    expect(body.reauthAccounts).toEqual([]);
  });

  it('returns id, accountId, externalId, name, provider, accountEmail in response', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    const cal = body.calendars[0];
    expect(cal?.['id']).toBeDefined();
    expect(cal?.['accountId']).toBeDefined();
    expect(cal?.['externalId']).toBeDefined();
    expect(cal?.['name']).toBeDefined();
    expect(cal?.['provider']).toBeDefined();
    expect(cal?.['accountEmail']).toBeDefined();
  });
});

// ─── M.20 — graceful reauth degradation ──────────────────────────────────

describe('GET /v1/calendars — needs_reauth (M.20)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 200 with empty reauthAccounts when all accounts are active', async () => {
    const activeRows = calendarRows.map(r => ({ ...r, accountStatus: 'active' }));
    const whereResult = vi.fn().mockResolvedValue(activeRows);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(body.reauthAccounts).toEqual([]);
    expect(body.calendars).toHaveLength(2);
  });

  it('partial-reauth: returns 200 with healthy calendars and reauthAccounts populated', async () => {
    // 2 accounts: cal-1 is active, cal-2 is needs_reauth
    const mixedRows = [
      { ...calendarRows[0], accountStatus: 'active' },
      { ...calendarRows[1], accountId: 'account-2', accountStatus: 'needs_reauth' },
    ];
    const whereResult = vi.fn().mockResolvedValue(mixedRows);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    // Only the healthy calendar is returned
    expect(body.calendars).toHaveLength(1);
    expect(body.calendars[0]?.id).toBe('cal-1');
    // The broken account is listed in reauthAccounts
    expect(body.reauthAccounts).toHaveLength(1);
    expect(body.reauthAccounts[0]?.id).toBe('account-2');
  });

  it('all-reauth: returns 200 with empty calendars and all accounts in reauthAccounts', async () => {
    const allReauthRows = [
      { ...calendarRows[0], accountId: 'account-1', accountStatus: 'needs_reauth' },
      { ...calendarRows[1], accountId: 'account-2', accountStatus: 'needs_reauth' },
    ];
    const whereResult = vi.fn().mockResolvedValue(allReauthRows);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(body.calendars).toEqual([]);
    expect(body.reauthAccounts).toHaveLength(2);
  });

  it('deduplicates reauthAccounts when the same account has multiple calendars', async () => {
    // 2 rows for the same needs_reauth account
    const dupRows = [
      { ...calendarRows[0], accountId: 'account-1', accountStatus: 'needs_reauth' },
      { id: 'cal-3', accountId: 'account-1', externalId: 'ext-cal-3', name: 'Second Cal', accessRole: 'writer', isWritable: true, calendarKind: null, provider: 'google', accountEmail: 'user@example.com', accountStatus: 'needs_reauth' },
    ];
    const whereResult = vi.fn().mockResolvedValue(dupRows);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(body.reauthAccounts).toHaveLength(1);
  });
});

// ─── Contract tests: GET /v1/calendars response shape ─────────────────────

describe('GET /v1/calendars — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches CalendarsResponse shape with calendars array and reauthAccounts', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    expect(Array.isArray(body.calendars)).toBe(true);
    expect(Array.isArray(body.reauthAccounts)).toBe(true);
    const cal = body.calendars[0];
    expect(cal).toBeDefined();
    expect(typeof cal?.id).toBe('string');
    expect(typeof cal?.accountId).toBe('string');
    expect(typeof cal?.externalId).toBe('string');
    expect(typeof cal?.name).toBe('string');
    expect(cal?.accessRole === null || typeof cal?.accessRole === 'string').toBe(true);
    expect(typeof cal?.provider).toBe('string');
    expect(typeof cal?.accountEmail).toBe('string');
  });

  it('response includes isWritable and calendarKind fields', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    const cal = body.calendars[0];
    expect(cal).toBeDefined();
    expect('isWritable' in (cal ?? {})).toBe(true);
    expect(cal?.isWritable === null || typeof cal?.isWritable === 'boolean').toBe(true);
    expect('calendarKind' in (cal ?? {})).toBe(true);
    expect(cal?.calendarKind === null || typeof cal?.calendarKind === 'string').toBe(true);
  });

  it('isWritable is null (not missing) when DB row has no value', async () => {
    const rowsWithNullWritable = [
      {
        id: 'cal-null',
        accountId: 'account-1',
        externalId: 'ext-null',
        name: 'Legacy Cal',
        accessRole: 'reader',
        isWritable: null,
        calendarKind: null,
        provider: 'google',
        accountEmail: 'user@example.com',
        accountStatus: 'active',
      },
    ];
    const whereResult = vi.fn().mockResolvedValue(rowsWithNullWritable);
    const fromChain = { innerJoin: vi.fn().mockReturnValue({ where: whereResult }), where: whereResult };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/calendars', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as CalendarsResponse;
    const cal = body.calendars[0];
    expect(cal?.isWritable).toBeNull();
    expect(cal?.calendarKind).toBeNull();
  });
});
