import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncMappings as syncMappingsTable } from '@calcloak/shared/schema';
import type { ActivityResponse, MappingStatsResponse, SyncHistoryResponse, SyncMappingResponse, SyncStatusResponse } from '@calcloak/shared/types';

// Mock ioredis — Redis client used for rate limiting in sync trigger
const mockRedisSet = vi.fn().mockResolvedValue('OK');
vi.mock('ioredis', () => {
  const MockRedis = vi.fn().mockImplementation(() => ({
    set: mockRedisSet,
    incr: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    on: vi.fn().mockReturnThis(),
  }));
  return { default: MockRedis, Redis: MockRedis };
});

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

// Mock pino
vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Mock @calcloak/engine/sync/queue
const mockEnqueueCalendarSync = vi.fn().mockResolvedValue(undefined);
const mockEnqueueRepointMapping = vi.fn().mockResolvedValue(undefined);
vi.mock('@calcloak/engine/sync/queue', () => ({
  SYNC_POLL_INTERVAL_MS: 15 * 60 * 1000,
  SUBSCRIBED_POLL_INTERVAL_MS: 60 * 60 * 1000,
  getSyncQueue: vi.fn().mockReturnValue({
    add: vi.fn().mockResolvedValue(undefined),
  }),
  getWindowRefreshQueue: vi.fn().mockReturnValue({}),
  getSubscribedSyncQueue: vi.fn().mockReturnValue({}),
  scheduleUserSync: vi.fn().mockResolvedValue(undefined),
  scheduleUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  scheduleUserSubscribedSync: vi.fn().mockResolvedValue(undefined),
  windowRefreshStaggerMs: (userId: string) => (userId.charCodeAt(0) % 4) * 60 * 60 * 1000,
  getCleanupMappingQueue: vi.fn().mockReturnValue({}),
  enqueueCleanupMapping: vi.fn().mockResolvedValue(undefined),
  getResetMappingQueue: vi.fn().mockReturnValue({}),
  enqueueResetMapping: vi.fn().mockResolvedValue(undefined),
  getRepointMappingQueue: vi.fn().mockReturnValue({}),
  enqueueRepointMapping: (...args: unknown[]): Promise<void> =>
    mockEnqueueRepointMapping(...args) as Promise<void>,
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  enqueueWebhookSubscribe: vi.fn().mockResolvedValue(undefined),
  enqueueCalendarSync: (...args: unknown[]): Promise<void> =>
    mockEnqueueCalendarSync(...args) as Promise<void>,
}));

// requireActive is tested separately — pass through in sync-mapping-route tests
vi.mock('../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

// Mock @calcloak/engine/db/repository — used by the POST handler to clear the source syncToken
const mockUpdateCalendarSyncToken = vi.fn().mockResolvedValue(undefined);
const mockPauseSyncMapping = vi.fn().mockResolvedValue({ id: 'mapping-1', pausedAt: '2026-01-01T00:00:00.000Z' });
const mockUnpauseSyncMapping = vi.fn().mockResolvedValue({ id: 'mapping-1', pausedAt: null });
vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    updateCalendarSyncToken: (...args: unknown[]): Promise<void> => mockUpdateCalendarSyncToken(...args) as Promise<void>,
    pauseSyncMapping: (...args: unknown[]) => mockPauseSyncMapping(...args) as Promise<unknown>,
    unpauseSyncMapping: (...args: unknown[]) => mockUnpauseSyncMapping(...args) as Promise<unknown>,
  }),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);
const FAKE_TOKEN = 'Bearer fake-valid-token';

const calOwnedByUser = {
  id: 'cal-1',
  accountId: 'account-1',
  externalId: 'ext-cal-1',
  name: 'My Calendar',
  accessRole: 'owner',
  accountUserId: 'user-123',
};

const calDestination = {
  id: 'cal-2',
  accountId: 'account-2',
  externalId: 'ext-cal-2',
  name: 'Work Calendar',
  accessRole: 'writer',
  accountUserId: 'user-123',
};

const calReadOnly = {
  id: 'cal-3',
  accountId: 'account-1',
  externalId: 'ext-cal-3',
  name: 'Shared Calendar',
  accessRole: 'reader',
  accountUserId: 'user-123',
};

const calFreeBusy = {
  id: 'cal-4',
  accountId: 'account-1',
  externalId: 'ext-cal-4',
  name: 'Free/Busy Calendar',
  accessRole: 'freeBusyReader',
  accountUserId: 'user-123',
};

const calOtherUser = {
  id: 'cal-5',
  accountId: 'account-5',
  externalId: 'ext-cal-5',
  name: 'Other User Calendar',
  accessRole: 'owner',
  accountUserId: 'other-user',
};

const mappingRow = {
  id: 'mapping-1',
  sourceCalendarId: 'cal-1',
  destinationCalendarId: 'cal-2',
  bidirectional: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const mappingWithCalendars = {
  id: 'mapping-1',
  sourceCalendar: {
    id: 'cal-1',
    name: 'My Calendar',
    accountEmail: 'user@example.com',
    provider: 'google',
  },
  destinationCalendar: {
    id: 'cal-2',
    name: 'Work Calendar',
    accountEmail: 'user@work.com',
    provider: 'microsoft',
  },
  createdAt: '2026-01-01T00:00:00.000Z',
};

// Flat row matching what the join query actually returns from the DB
const mappingDbRow = {
  id: 'mapping-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  srcId: 'cal-1',
  srcName: 'My Calendar',
  srcAccountId: 'account-1',
  srcAccountEmail: 'user@example.com',
  srcProvider: 'google',
  srcLastSyncedAt: '2026-01-01T12:00:00.000Z',
  dstId: 'cal-2',
  dstName: 'Work Calendar',
  dstAccountId: 'account-2',
  dstAccountEmail: 'user@work.com',
  dstProvider: 'microsoft',
  bidirectional: false,
};

// Calendar lookup row with account info (for single cal lookups)
function makeCalLookupRow(cal: typeof calOwnedByUser) {
  return {
    id: cal.id,
    accountId: cal.accountId,
    externalId: cal.externalId,
    name: cal.name,
    accessRole: cal.accessRole,
    isWritable: (cal as { isWritable?: boolean | null }).isWritable ?? null,
    calendarKind: (cal as { calendarKind?: string | null }).calendarKind ?? null,
    accountUserId: cal.accountUserId,
    accountEmail: (cal as { accountEmail?: string }).accountEmail ?? 'user@example.com',
    accountProvider: (cal as { accountProvider?: string }).accountProvider ?? 'google',
  };
}

/**
 * Walks only the queryChunks arrays of a Drizzle SQL tree and returns true if
 * any node within has .name === columnName (i.e. a column reference).
 *
 * Deliberately walks ONLY queryChunks (not all object properties) to avoid
 * traversing circular Drizzle Proxy internals which cause OOM.
 */
function whereReferencesColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    // Check if this node IS the column reference
    if (typeof n['name'] === 'string' && n['name'] === columnName) {
      return true;
    }
    // Only recurse through queryChunks — avoids circular Drizzle column Proxy traversal
    const chunks = n['queryChunks'];
    if (Array.isArray(chunks)) {
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  return false;
}

/**
 * Walks a Drizzle SQL object's queryChunks recursively and returns true if the
 * tree contains an isNull(col) node whose column.name === columnName.
 *
 * Drizzle encodes isNull(col) as { queryChunks: [{ value: [''] }, columnObject, { value: [' is null'] }] }.
 * The column object at queryChunks[1] carries .name in snake_case (e.g. 'deleted_at').
 */
function hasIsNullOnColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    const chunks = n['queryChunks'];
    if (Array.isArray(chunks) && (chunks as unknown[]).length >= 3) {
      const c1 = (chunks as unknown[])[1];
      const c2 = (chunks as unknown[])[2];
      const c1name = (c1 as Record<string, unknown> | null)?.['name'];
      const c2raw = (c2 as Record<string, unknown> | null)?.['value'];
      const c2val = Array.isArray(c2raw) ? (c2raw as unknown[]).join('') : typeof c2raw === 'string' ? c2raw : '';
      if (c1name === columnName && c2val.toLowerCase().includes('null')) {
        return true;
      }
      // Recurse into queryChunks only — avoids circular Drizzle Proxy traversal
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
    else if (Array.isArray(chunks)) {
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  return false;
}

function makeChain(finalResult: unknown, whereOverride?: ReturnType<typeof vi.fn>): Record<string, unknown> {
  // Build a self-referencing chain for any join depth
  const chain: Record<string, unknown> = {};
  const terminalWhere = whereOverride ?? vi.fn().mockResolvedValue(finalResult);
  chain['where'] = terminalWhere;
  chain['innerJoin'] = vi.fn().mockReturnValue(chain);
  return chain;
}

/** Chain where resolution happens at .offset() (used for history query) */
function makeOffsetChain(finalResult: unknown): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  chain['innerJoin'] = vi.fn().mockReturnValue(chain);
  chain['where'] = vi.fn().mockReturnValue(chain);
  chain['orderBy'] = vi.fn().mockReturnValue(chain);
  chain['limit'] = vi.fn().mockReturnValue(chain);
  chain['offset'] = vi.fn().mockResolvedValue(finalResult);
  return chain;
}

/** Chain where resolution happens at .limit() (used for lastSyncAt query) */
function makeLimitChain(finalResult: unknown): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  chain['innerJoin'] = vi.fn().mockReturnValue(chain);
  chain['where'] = vi.fn().mockReturnValue(chain);
  chain['orderBy'] = vi.fn().mockReturnValue(chain);
  chain['limit'] = vi.fn().mockResolvedValue(finalResult);
  return chain;
}

function makeMockDb(overrides: Record<string, unknown> = {}) {
  const defaultResult = [mappingWithCalendars];
  const chain = makeChain(defaultResult);
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue(chain),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([mappingRow]),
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
  vi.stubEnv('REDIS_URL', 'redis://localhost:6379');

  const { syncMappingsRouter, syncRouter } = await import('./syncMappings.js');
  const app = new Hono<{ Variables: { db: typeof mockDb; user: { userId: string; role: string } } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/sync-mappings', syncMappingsRouter);
  app.route('/v1/sync', syncRouter);
  return app;
}

// ─── GET /v1/sync-mappings ─────────────────────────────────────────────────

describe('GET /v1/sync-mappings', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns sync mappings with nested source and destination calendar details', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    expect(Array.isArray(body)).toBe(true);
    const mapping = body[0];
    expect(mapping).toBeDefined();
    expect(mapping?.['sourceCalendar']).toBeDefined();
    expect(mapping?.['destinationCalendar']).toBeDefined();
  });

  // reconnect identity guard: the client needs the owning accountId on each
  // side of the mapping to precisely target the broken account (not resolvable from
  // /calendars alone, since needs_reauth accounts' calendars are excluded there).
  it('includes accountId on sourceCalendar and destinationCalendar', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Array<{ sourceCalendar: { accountId: string }; destinationCalendar: { accountId: string } }>;
    const mapping = body[0];
    expect(mapping?.sourceCalendar.accountId).toBe('account-1');
    expect(mapping?.destinationCalendar.accountId).toBe('account-2');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings');

    expect(res.status).toBe(401);
  });

  it('includes lastSyncedAt from sync_history for each mapping', async () => {
    let selectCallCount = 0;
    const syncDate = new Date('2026-01-01T12:00:00.000Z');
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Main join query
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        // Per-mapping sync_history query (resolves at .limit())
        return { from: vi.fn().mockReturnValue(makeLimitChain([{ startedAt: syncDate }])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const mapping = body[0];
    expect(mapping?.['lastSyncedAt']).toBe('2026-01-01T12:00:00.000Z');
  });

  it('returns lastSyncedAt as null for a newly created mapping with no sync history', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Main join query returns a mapping
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        // No sync_history for this mapping
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const mapping = body[0];
    expect(mapping?.['lastSyncedAt']).toBeNull();
  });

  it('returns a live mapping in the response', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as unknown[];
    expect(body).toHaveLength(1);
  });

  it('returns empty list when a soft-deleted account causes the join to match no rows', async () => {
    // The route WHERE clause includes isNull(srcAcct.deletedAt) and isNull(dstAcct.deletedAt).
    // When those conditions exclude the row, the DB returns []; the route must return [].
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Main join returns empty — simulates soft-deleted account being filtered out
          return { from: vi.fn().mockReturnValue(makeChain([])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as unknown[];
    expect(body).toHaveLength(0);
  });
});

// ─── POST /v1/sync-mappings ────────────────────────────────────────────────

describe('POST /v1/sync-mappings', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 404 if source calendar does not exist', async () => {
    // Both calendar lookups return empty
    const whereResult = vi.fn().mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'nonexistent', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 if source calendar account is soft-deleted (security: no bypass via deleted account)', async () => {
    // The WHERE clause includes isNull(accounts.deletedAt); a soft-deleted account
    // makes the join return no rows → 404, not 403.
    const whereResult = vi.fn().mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 if destination calendar account is soft-deleted (security: no bypass via deleted account)', async () => {
    // Source lookup succeeds; destination account is soft-deleted → join returns empty → 404.
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 403 if source calendar belongs to another user', async () => {
    // Source calendar belongs to another user
    const whereResult = vi.fn().mockResolvedValue([makeCalLookupRow(calOtherUser)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-5', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 403 if destination calendar belongs to another user', async () => {
    // Source is owned, destination is another user's
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calOtherUser)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-5' }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('returns 400 if source and destination are the same calendar', async () => {
    const whereResult = vi.fn().mockResolvedValue([makeCalLookupRow(calOwnedByUser)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-1' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 with DESTINATION_CALENDAR_READ_ONLY if destination calendar has reader access role', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calReadOnly)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-3' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('DESTINATION_CALENDAR_READ_ONLY');
    expect(body.error.message).toContain('read-only');
  });

  it('returns 400 with DESTINATION_CALENDAR_READ_ONLY if destination calendar has freeBusyReader access role', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calFreeBusy)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-4' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('DESTINATION_CALENDAR_READ_ONLY');
    expect(body.error.message).toContain('read-only');
  });

  it('returns 400 with SOURCE_CALENDAR_NO_EVENT_ACCESS if source is freeBusyReader', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calFreeBusy)]) // source is freeBusyReader
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-4', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('SOURCE_CALENDAR_NO_EVENT_ACCESS');
    expect(body.error.message).toContain('free/busy');
  });

  it('returns 400 with BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS if source is read-only and bidirectional requested', async () => {
    const calReadOnlySrc = { ...calReadOnly, id: 'cal-3-src' };
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calReadOnlySrc)]) // source is reader
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)]); // dest is writer
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-3-src', destinationCalendarId: 'cal-2', bidirectional: true }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS');
    expect(body.error.message).toContain('Bidirectional');
  });

  it('returns 400 with DESTINATION_CALENDAR_READ_ONLY (not BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS) when bidirectional is true but destination is read-only', async () => {
    // Pins guard ordering: destination read-only check fires before the bidirectional check
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)]) // source is owner (writable)
      .mockResolvedValueOnce([makeCalLookupRow(calReadOnly)]); // dest is reader (read-only)
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-3', bidirectional: true }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('DESTINATION_CALENDAR_READ_ONLY');
    expect(body.error.message).toContain('read-only');
  });

  it('returns 201 with happy path when source and destination are both writable (owner + writer)', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]); // no existing mapping
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', bidirectional: true }),
    });

    expect(res.status).toBe(201);
  });

  it('returns 409 if a mapping for this pair already exists', async () => {
    // Both cals found and valid, but insert throws conflict
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]); // no existing mapping in duplicate check
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    // Duplicate check returns a mapping (pair already exists)
    const duplicateCheckWhere = vi.fn().mockResolvedValue([mappingRow]);
    const duplicateFromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: duplicateCheckWhere }),
      where: duplicateCheckWhere,
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount <= 2) {
          return { from: vi.fn().mockReturnValue(fromChain) };
        }
        return { from: vi.fn().mockReturnValue(duplicateFromChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('CONFLICT');
  });

  it('returns 201 with full mapping shape on success', async () => {
    // All validations pass
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]); // no existing mapping
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['id']).toBeDefined();
    expect(body['sourceCalendar']).toBeDefined();
    expect(body['destinationCalendar']).toBeDefined();
    expect(body['createdAt']).toBeDefined();
  });

  it('calls scheduleUserSync after successful insert', async () => {
    const { scheduleUserSync, SYNC_POLL_INTERVAL_MS } = await import('@calcloak/engine/sync/queue');
    vi.mocked(scheduleUserSync).mockClear();

    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    expect(vi.mocked(scheduleUserSync)).toHaveBeenCalledWith(
      expect.anything(),
      'user-123',
      SYNC_POLL_INTERVAL_MS,
    );
  });

  it('enqueues a webhook-subscribe job with sourceCalendarId after successful insert', async () => {
    const { enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');
    vi.mocked(enqueueWebhookSubscribe).mockClear();

    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    expect(vi.mocked(enqueueWebhookSubscribe)).toHaveBeenCalledOnce();
    const [, calId] = (vi.mocked(enqueueWebhookSubscribe).mock.calls as unknown as [unknown, string][])[0] ?? [];
    expect(calId).toBe('cal-1');
  });

  it('returns 201 even when enqueueWebhookSubscribe fails (best-effort)', async () => {
    const { enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');
    vi.mocked(enqueueWebhookSubscribe).mockRejectedValueOnce(new Error('Redis unavailable'));

    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
  });

  it('does not enqueue webhook-subscribe job when mapping creation fails', async () => {
    const { enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');
    vi.mocked(enqueueWebhookSubscribe).mockClear();

    // Source calendar not found → returns 404 before insert
    const whereResult = vi.fn().mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'nonexistent', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(404);
    expect(vi.mocked(enqueueWebhookSubscribe)).not.toHaveBeenCalled();
  });

  it('skips webhook-subscribe when source calendar is a subscribed (public) calendar', async () => {
    const { enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');
    vi.mocked(enqueueWebhookSubscribe).mockClear();

    // Source is a subscribed public calendar (calendarKind = 'subscribed', isWritable = false)
    const calSubscribedSrc = {
      ...calOwnedByUser,
      calendarKind: 'subscribed' as string,
      isWritable: false as boolean,
    };
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calSubscribedSrc)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    // Mapping creation succeeds (subscribed calendars can be source), but webhook subscribe should NOT be enqueued
    expect(res.status).toBe(201);
    expect(vi.mocked(enqueueWebhookSubscribe)).not.toHaveBeenCalled();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(401);
  });

  it('passes bidirectional: true to insert and returns it in response', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, bidirectional: true }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', bidirectional: true }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['bidirectional']).toBe(true);

    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    const firstCall = allCalls[0];
    expect(firstCall?.[0]?.['bidirectional']).toBe(true);
  });

  it('defaults bidirectional to false when not provided', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, bidirectional: false }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['bidirectional']).toBe(false);

    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    const firstCall = allCalls[0];
    expect(firstCall?.[0]?.['bidirectional']).toBe(false);
  });

  it('returns bidirectional in GET /v1/sync-mappings response', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([{ ...mappingDbRow, bidirectional: true }])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const mapping = body[0];
    expect(mapping?.['bidirectional']).toBe(true);
  });

  it('returns busyBlockType from DB row in GET /v1/sync-mappings response', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([{ ...mappingDbRow, busyBlockType: 'focusTime' }])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const mapping = body[0];
    expect(mapping?.['busyBlockType']).toBe('focusTime');
  });

  it('defaults busyBlockType to "default" when DB row has no busyBlockType (null)', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Simulate old row without busyBlockType (null means missing/pre-migration)
          return { from: vi.fn().mockReturnValue(makeChain([{ ...mappingDbRow, busyBlockType: null }])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    const mapping = body[0];
    expect(mapping?.['busyBlockType']).toBe('default');
  });

  it('clears syncToken on the source calendar after inserting a new mapping', async () => {
    mockUpdateCalendarSyncToken.mockClear();

    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    expect(mockUpdateCalendarSyncToken).toHaveBeenCalledOnce();
    expect(mockUpdateCalendarSyncToken).toHaveBeenCalledWith('cal-1', null);
  });

  // M.15 — name field
  it('accepts optional name and persists it in the insert', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, name: 'My Mapping' }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', name: 'My Mapping' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['name']).toBe('My Mapping');

    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(allCalls[0]?.[0]?.['name']).toBe('My Mapping');
  });

  it('trims name and converts empty-after-trim to null', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, name: null }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', name: '   ' }),
    });

    expect(res.status).toBe(201);
    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(allCalls[0]?.[0]?.['name']).toBeNull();
  });

  it('returns 400 when name exceeds 100 characters', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', name: 'a'.repeat(101) }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  // busyBlockType POST tests
  it('accepts busyBlockType=outOfOffice and persists it in the insert', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, busyBlockType: 'outOfOffice' }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', busyBlockType: 'outOfOffice' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['busyBlockType']).toBe('outOfOffice');

    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(allCalls[0]?.[0]?.['busyBlockType']).toBe('outOfOffice');
  });

  it('defaults busyBlockType to default when not provided in POST', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, busyBlockType: 'default' }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['busyBlockType']).toBe('default');

    const allCalls = insertValues.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(allCalls[0]?.[0]?.['busyBlockType']).toBe('default');
  });

  it('returns 400 when busyBlockType is an invalid value', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', busyBlockType: 'vacation' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts name exactly 100 characters', async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ ...mappingRow, name: 'a'.repeat(100) }]),
    });
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', name: 'a'.repeat(100) }),
    });

    expect(res.status).toBe(201);
  });

  it('returns name: null in response when name is not provided', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body['name']).toBeNull();
  });

  // M.10 — reverse-direction duplicate check
  it('returns 409 with REVERSE_MAPPING_EXISTS when reverse pair already exists (non-bidirectional)', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValueOnce([]) // forward dup check — no forward mapping
      .mockResolvedValue([{ id: 'reverse-mapping-id', bidirectional: false }]); // reverse dup check
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('REVERSE_MAPPING_EXISTS');
    expect(body.error.message).toContain('opposite direction');
  });

  it('returns 409 with REVERSE_MAPPING_EXISTS and bidirectional message when reverse is already bidirectional', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValueOnce([]) // forward dup check
      .mockResolvedValue([{ id: 'reverse-mapping-id', bidirectional: true }]); // reverse is bidirectional
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('REVERSE_MAPPING_EXISTS');
    expect(body.error.message).toContain('bidirectional');
  });
});

// ─── GET /v1/sync-mappings — name field ───────────────────────────────────

describe('GET /v1/sync-mappings — name field (M.15)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns name from DB in each mapping', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([{ ...mappingDbRow, name: 'My Work Sync' }])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    expect(body[0]?.['name']).toBe('My Work Sync');
  });

  it('returns name as null when no name set', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([{ ...mappingDbRow, name: null }])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    expect(body[0]?.['name']).toBeNull();
  });
});

// ─── PATCH /v1/sync-mappings/:id — rename (M.16) ─────────────────────────

describe('PATCH /v1/sync-mappings/:id', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('updates name and returns 200 with id and new name', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const whereUpdateResult = vi.fn().mockResolvedValue(undefined);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({ where: whereUpdateResult }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed Mapping' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['name']).toBe('Renamed Mapping');
    expect(body['id']).toBe('mapping-1');
  });

  it('returns 404 when mapping not found or not owned', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/nonexistent', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 when mapping belongs to another user', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'other-user' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 when name exceeds 100 characters', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'a'.repeat(101) }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when name field is missing from body', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bidirectional: true }),
    });

    expect(res.status).toBe(400);
  });

  it('sets name to null when null is sent', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const setFn = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
      update: vi.fn().mockReturnValue({ set: setFn }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: null }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['name']).toBeNull();
    const setCalls = setFn.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(setCalls[0]?.[0]?.['name']).toBeNull();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(401);
  });

  // busyBlockType PATCH tests
  it('updates busyBlockType and returns 200 with id and new busyBlockType', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const setFn = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
      update: vi.fn().mockReturnValue({ set: setFn }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ busyBlockType: 'outOfOffice' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['busyBlockType']).toBe('outOfOffice');
    expect(body['id']).toBe('mapping-1');

    const setCalls = setFn.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(setCalls[0]?.[0]?.['busyBlockType']).toBe('outOfOffice');
  });

  it('returns 400 when busyBlockType is invalid', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ busyBlockType: 'invalid-type' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts both name and busyBlockType in a single PATCH', async () => {
    const whereOwnerResult = vi.fn().mockResolvedValue([{ id: 'mapping-1', accountUserId: 'user-123' }]);
    const ownerChain = {
      innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: whereOwnerResult }), where: whereOwnerResult }),
      where: whereOwnerResult,
    };
    const setFn = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(ownerChain) }),
      update: vi.fn().mockReturnValue({ set: setFn }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1', {
      method: 'PATCH',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Work Sync', busyBlockType: 'focusTime' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['name']).toBe('Work Sync');
    expect(body['busyBlockType']).toBe('focusTime');

    const setCalls = setFn.mock.calls as unknown as Array<[Record<string, unknown>]>;
    expect(setCalls[0]?.[0]?.['name']).toBe('Work Sync');
    expect(setCalls[0]?.[0]?.['busyBlockType']).toBe('focusTime');
  });
});

// ─── GET /v1/sync/status ──────────────────────────────────────────────────

describe('GET /v1/sync/status', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns sync status with lastRunAt, totalEventLinksCount, and accountsNeedingReauth', async () => {
    const whereResult = vi.fn().mockResolvedValue([
      { lastSyncedAt: '2026-01-01T00:00:00.000Z', accountStatus: 'active', accountEmail: 'user@example.com' },
    ]);
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect('lastRunAt' in body).toBe(true);
    expect('totalEventLinksCount' in body).toBe(true);
    expect('accountsNeedingReauth' in body).toBe(true);
    expect(Array.isArray(body['accountsNeedingReauth'])).toBe(true);
  });

  it('returns lastRunAt as null when no calendars have been synced', async () => {
    const whereResult = vi.fn().mockResolvedValue([
      { lastSyncedAt: null, accountStatus: 'active', accountEmail: 'user@example.com' },
    ]);
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { lastRunAt: null };
    expect(body.lastRunAt).toBeNull();
  });

  it('returns accountsNeedingReauth list when accounts have needs_reauth status', async () => {
    const reauthRows = [
      { lastSyncedAt: null, accountStatus: 'needs_reauth', accountEmail: 'user@example.com' },
    ];
    const whereResult = vi.fn().mockResolvedValue(reauthRows);
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { accountsNeedingReauth: string[] };
    expect(body.accountsNeedingReauth).toContain('user@example.com');
  });

  it('returns empty accountsNeedingReauth when all accounts are active', async () => {
    const activeRows = [
      { lastSyncedAt: '2026-01-01T00:00:00.000Z', accountStatus: 'active', accountEmail: 'user@example.com' },
    ];
    const whereResult = vi.fn().mockResolvedValue(activeRows);
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { accountsNeedingReauth: string[] };
    expect(body.accountsNeedingReauth).toEqual([]);
  });

  // soft-deleted mapping event links excluded from totalEventLinksCount
  it('excludes event links of soft-deleted mappings from totalEventLinksCount', async () => {
    // calRows query (query 1) returns an active account; linkRows query (query 2) returns
    // empty because the isNull(syncMappings.deletedAt) filter on userMappingsSubquery
    // excludes the soft-deleted mapping — so no event links are counted.
    const whereResult = vi.fn()
      .mockResolvedValueOnce([{ lastSyncedAt: '2026-01-01T00:00:00.000Z', accountStatus: 'active', accountEmail: 'user@example.com' }]) // calRows
      .mockResolvedValue([]); // linkRows (soft-deleted mapping filtered)
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { totalEventLinksCount: number };
    expect(body.totalEventLinksCount).toBe(0);

    // Prove the userMappingsSubquery WHERE filters soft-deleted mappings.
    // With all fixes: calRows, userCalendarsSubquery, and userMappingsSubquery each
    // contribute a deleted_at isNull. Count must be >= 3; if this fix is absent, it's 2.
    const whereCalls = whereResult.mock.calls as unknown as [unknown][];
    const isNullCount = whereCalls.filter(([arg]) => hasIsNullOnColumn(arg, 'deleted_at')).length;
    expect(isNullCount).toBeGreaterThanOrEqual(3);
  });

  // soft-deleted account excluded from accountsNeedingReauth and lastRunAt
  it('excludes soft-deleted accounts from accountsNeedingReauth and lastRunAt', async () => {
    // calRows query returns empty because isNull(accounts.deletedAt) filters the soft-deleted
    // needs_reauth account. So accountsNeedingReauth must be [] and lastRunAt must be null.
    const whereResult = vi.fn()
      .mockResolvedValueOnce([]) // calRows — soft-deleted account filtered out
      .mockResolvedValue([]); // linkRows
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { accountsNeedingReauth: string[]; lastRunAt: null };
    expect(body.accountsNeedingReauth).toEqual([]);
    expect(body.lastRunAt).toBeNull();

    // Prove the calRows WHERE filters soft-deleted accounts.
    // With all fixes: calRows, userCalendarsSubquery, and userMappingsSubquery each
    // contribute a deleted_at isNull. Count must be >= 3; if the calRows fix is
    // absent, count drops to 2.
    const whereCalls = whereResult.mock.calls as unknown as [unknown][];
    const isNullCount = whereCalls.filter(([arg]) => hasIsNullOnColumn(arg, 'deleted_at')).length;
    expect(isNullCount).toBeGreaterThanOrEqual(3);
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status');

    expect(res.status).toBe(401);
  });
});

// ─── POST /v1/sync/trigger ────────────────────────────────────────────────

describe('POST /v1/sync/trigger', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    mockRedisSet.mockResolvedValue('OK'); // fresh window — allow request
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 202 and enqueues a job', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/trigger', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
  });

  it('returns 429 on second call within 1 minute', async () => {
    // First call returns 'OK' (key set); second returns null (key already exists = rate limited)
    mockRedisSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/sync/trigger', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    const res = await app.request('/v1/sync/trigger', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(429);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/trigger', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });

  // Regression: manual trigger must use enqueueCalendarSync with trigger:'manual'
  it('calls enqueueCalendarSync with trigger: manual', async () => {
    mockEnqueueCalendarSync.mockClear();
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    await app.request('/v1/sync/trigger', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(mockEnqueueCalendarSync).toHaveBeenCalledOnce();
    const calls = mockEnqueueCalendarSync.mock.calls as unknown as [unknown, string, { trigger: string; priority: number }][];
    expect(calls[0]?.[2]?.trigger).toBe('manual');
  });
});

// ─── GET /v1/sync-mappings/:id/history ────────────────────────────────────

const historyEntry1 = {
  id: 'hist-1',
  syncMappingId: 'mapping-1',
  direction: 'forward',
  trigger: 'poll',
  eventsProcessed: 5,
  eventsCreated: 2,
  eventsUpdated: 1,
  eventsDeleted: 0,
  outcome: 'success',
  errorSummary: null,
  startedAt: new Date('2026-03-01T10:00:00.000Z'),
  completedAt: new Date('2026-03-01T10:00:05.000Z'),
};

const historyEntry2 = {
  id: 'hist-2',
  syncMappingId: 'mapping-1',
  direction: 'reverse',
  trigger: 'webhook',
  eventsProcessed: 3,
  eventsCreated: 0,
  eventsUpdated: 3,
  eventsDeleted: 0,
  outcome: 'failed',
  errorSummary: 'API error',
  startedAt: new Date('2026-03-02T10:00:00.000Z'),
  completedAt: new Date('2026-03-02T10:00:10.000Z'),
};

const mappingOwnerRow = {
  id: 'mapping-1',
  accountUserId: 'user-123',
};

describe('GET /v1/sync-mappings/:id/history', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns history entries ordered by started_at DESC with correct shape', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Ownership check
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        // History entries (resolves at .offset())
        return { from: vi.fn().mockReturnValue(makeOffsetChain([historyEntry2, historyEntry1])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { history: Record<string, unknown>[]; hasMore: boolean };
    expect(body.hasMore).toBe(false);
    expect(Array.isArray(body.history)).toBe(true);
    const entry = body.history[0];
    expect(entry).toBeDefined();
    expect(entry?.['id']).toBe('hist-2');
    expect(entry?.['direction']).toBe('reverse');
    expect(entry?.['trigger']).toBe('webhook');
    expect(entry?.['eventsProcessed']).toBe(3);
    expect(entry?.['eventsCreated']).toBe(0);
    expect(entry?.['eventsUpdated']).toBe(3);
    expect(entry?.['eventsDeleted']).toBe(0);
    expect(entry?.['outcome']).toBe('failed');
    expect(entry?.['errorSummary']).toBe('API error');
    expect(entry?.['durationMs']).toBe(10000);
  });

  it('computes durationMs as completedAt - startedAt in milliseconds', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeOffsetChain([historyEntry1])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { history: Record<string, unknown>[] };
    const entry = body.history[0];
    expect(entry?.['durationMs']).toBe(5000);
  });

  it('defaults to limit=50 and offset=0 when not specified', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeOffsetChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { history: unknown[]; hasMore: boolean };
    expect(body.hasMore).toBe(false);
    expect(body.history).toEqual([]);
  });

  it('respects limit and offset query params for pagination', async () => {
    const offsetChain = makeOffsetChain([historyEntry1]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(offsetChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history?limit=10&offset=20', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { history: unknown[]; hasMore: boolean };
    expect(body.hasMore).toBe(false);
    // limit+1 rows fetched to detect hasMore
    expect((offsetChain['limit'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(11);
    expect((offsetChain['offset'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(20);
  });

  it('caps limit at 200 when a larger value is requested', async () => {
    const offsetChain = makeOffsetChain([]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(offsetChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history?limit=300', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    // limit is capped at 200, fetches 201 to detect hasMore
    expect((offsetChain['limit'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(201);
  });

  it('clamps absurd offset to 100_000 (security: no deep index scan)', async () => {
    const offsetChain = makeOffsetChain([]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(offsetChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history?offset=2147483647', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect((offsetChain['offset'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(100_000);
  });

  it('hasMore is true when more rows exist beyond the requested limit', async () => {
    // Return limit+1 entries to trigger hasMore=true
    const limitRaw = 10;
    // Return 11 entries (limit+1) for limit=10 request
    const extraEntries = Array.from({ length: 11 }, (_, i) => ({
      ...historyEntry1,
      id: `hist-extra-${i}`,
    }));
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeOffsetChain(extraEntries)) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request(`/v1/sync-mappings/mapping-1/history?limit=${limitRaw}`, {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { history: unknown[]; hasMore: boolean };
    expect(body.hasMore).toBe(true);
    expect(body.history).toHaveLength(limitRaw);
  });

  it('returns 404 if mapping belongs to a different user', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([{ id: 'mapping-1', accountUserId: 'other-user' }])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 if mapping does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/nonexistent/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history');

    expect(res.status).toBe(401);
  });

  // H-History-1: history handler must NOT issue a COUNT query (uses limit+1 instead)
  it('issues exactly 2 db.select calls (ownership check + list) — no COUNT query (H-History-1)', async () => {
    let selectCallCount = 0;
    const selectMock = vi.fn().mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
      }
      return { from: vi.fn().mockReturnValue(makeOffsetChain([])) };
    });
    const mockDb = makeMockDb({ select: selectMock });
    const app = await makeApp(mockDb);

    await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(selectCallCount).toBe(2);
  });

  // W1 — soft-deleted mapping must return 404 (verifyMappingOwner filters isNull(deletedAt))
  it('returns 404 for a soft-deleted mapping (W1)', async () => {
    // verifyMappingOwner filters isNull(syncMappings.deletedAt) — soft-deleted rows are excluded.
    // Simulate by having the ownership check return no rows.
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/soft-deleted-id/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

// ─── GET /v1/sync-mappings/:id/stats ──────────────────────────────────────

describe('GET /v1/sync-mappings/:id/stats', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns stats with totalRuns, successfulRuns, failedRuns, successRate, and lastSyncAt', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Ownership check
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          // Aggregate counts (7-day window)
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 10, successfulRuns: 8 },
            ])),
          };
        }
        // lastSyncAt (resolves at .limit())
        return {
          from: vi.fn().mockReturnValue(makeLimitChain([
            { startedAt: new Date('2026-03-10T10:00:00.000Z') },
          ])),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['totalRuns']).toBe(10);
    expect(body['successfulRuns']).toBe(8);
    expect(body['failedRuns']).toBe(2);
    expect(body['successRate']).toBe(80.0);
    expect(body['lastSyncAt']).toBeDefined();
  });

  it('rounds successRate to 1 decimal place for non-integer rates', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          // 1 success out of 3 total = 33.333...% → should round to 33.3
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 3, successfulRuns: 1 },
            ])),
          };
        }
        return {
          from: vi.fn().mockReturnValue(makeLimitChain([
            { startedAt: new Date('2026-03-10T10:00:00.000Z') },
          ])),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['totalRuns']).toBe(3);
    expect(body['successfulRuns']).toBe(1);
    expect(body['failedRuns']).toBe(2);
    expect(body['successRate']).toBe(33.3);
  });

  it('returns successRate as null when totalRuns is 0', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 0, successfulRuns: 0 },
            ])),
          };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['successRate']).toBeNull();
    expect(body['totalRuns']).toBe(0);
    expect(body['failedRuns']).toBe(0);
  });

  it('returns lastSyncAt as null when no sync history exists', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 0, successfulRuns: 0 },
            ])),
          };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['lastSyncAt']).toBeNull();
  });

  it('returns lastSyncAt reflecting the most recent run regardless of 7-day window', async () => {
    let selectCallCount = 0;
    const oldDate = new Date('2026-02-01T10:00:00.000Z');
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 0, successfulRuns: 0 },
            ])),
          };
        }
        return {
          from: vi.fn().mockReturnValue(makeLimitChain([{ startedAt: oldDate }])),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['lastSyncAt']).toBe(oldDate.toISOString());
  });

  it('returns 404 if mapping belongs to a different user', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([{ id: 'mapping-1', accountUserId: 'other-user' }])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 if mapping does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/nonexistent/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats');

    expect(res.status).toBe(401);
  });

  // W1 — soft-deleted mapping must return 404 from /stats
  it('returns 404 for a soft-deleted mapping (W1)', async () => {
    // verifyMappingOwner filters isNull(syncMappings.deletedAt) — soft-deleted rows are excluded.
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/soft-deleted-id/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

// ─── POST /v1/sync-mappings/:id/cleanup ────────────────────────────────────

/**
 * Builds a mock db for the cleanup route's atomic UPDATE pattern.
 * The handler issues:
 *   1. db.select().from().innerJoin().where()  — subquery for inArray(); must NOT resolve
 *   2. db.update().set().where().returning()   — atomic soft-delete; returns [{id}] or []
 */
function makeCleanupMockDb(updateReturning: unknown[]): ReturnType<typeof makeMockDb> {
  // Subquery chain: .from().innerJoin().where() — non-thenable (used as SQL value)
  const subChain: Record<string, unknown> = {};
  subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
  subChain['where'] = vi.fn().mockReturnValue(subChain);

  return makeMockDb({
    select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(updateReturning),
        }),
      }),
    }),
  });
}

describe('POST /v1/sync-mappings/:id/cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('atomically soft-deletes and enqueues cleanup when user owns the mapping', async () => {
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');
    const mockDb = makeCleanupMockDb([{ id: 'mapping-1' }]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    const body = await res.json() as { message: string };
    expect(typeof body.message).toBe('string');
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledWith(expect.anything(), 'mapping-1', 'user-123');
  });

  it('returns 404 and does NOT enqueue when the atomic UPDATE returns no row (mapping missing or already-deleted)', async () => {
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');
    const mockDb = makeCleanupMockDb([]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(vi.mocked(enqueueCleanupMapping)).not.toHaveBeenCalled();
  });

  it('returns 404 when mapping does not belong to the requesting user (atomic ownership check)', async () => {
    // The atomic UPDATE's inArray subquery scopes ownership; a different-user mapping
    // matches no row in the subquery → UPDATE affects 0 rows → 404, no enqueue.
    // This test also asserts the UPDATE WHERE clause references source_calendar_id (the
    // inArray predicate) — dropping the ownership clause would fail this assertion.
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');

    let capturedUpdateWhereArg: unknown = undefined;
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((arg: unknown) => {
            capturedUpdateWhereArg = arg;
            return { returning: vi.fn().mockResolvedValue([]) };
          }),
        }),
      }),
    });

    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    expect(vi.mocked(enqueueCleanupMapping)).not.toHaveBeenCalled();
    // The UPDATE WHERE must include inArray(sourceCalendarId, ownerSubquery) — the ownership
    // predicate. Dropping it from the route would cause this assertion to fail.
    expect(capturedUpdateWhereArg).toBeDefined();
    expect(whereReferencesColumn(capturedUpdateWhereArg, 'source_calendar_id')).toBe(true);
  });

  it('returns 404 on a concurrent retry after the first call already soft-deleted the mapping', async () => {
    // Simulates the race: first call succeeds (UPDATE returns row), second call
    // finds deleted_at IS NOT NULL → UPDATE returns empty → 404, no second enqueue.
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');

    let callCount = 0;
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation((): Promise<{ id: string }[]> => {
              callCount++;
              return Promise.resolve(callCount === 1 ? [{ id: 'mapping-1' }] : []);
            }),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res1 = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });
    const res2 = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res1.status).toBe(202);
    expect(res2.status).toBe(404);
    // enqueueCleanupMapping called exactly once — not on the second (no-op) call
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledTimes(1);
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });
});

// ─── POST /v1/sync-mappings/bulk-cleanup ──────────────────────────────────

describe('POST /v1/sync-mappings/bulk-cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('deletes owned mappings and enqueues cleanup for each', async () => {
    const { enqueueCleanupMapping, getCleanupMappingQueue } = await import('@calcloak/engine/sync/queue');
    let callCount = 0;
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation((): Promise<{ id: string }[]> => {
              callCount++;
              return Promise.resolve([{ id: `mapping-${callCount}` }]);
            }),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-1', 'mapping-2'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { deleted: string[]; skipped: string[] };
    expect(body.deleted).toEqual(['mapping-1', 'mapping-2']);
    expect(body.skipped).toEqual([]);
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledTimes(2);
    const cleanupQueue = vi.mocked(getCleanupMappingQueue).mock.results[0]?.value as unknown;
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledWith(cleanupQueue, 'mapping-1', 'user-123');
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledWith(cleanupQueue, 'mapping-2', 'user-123');
  });

  it('dedupes ids — duplicate id in payload deleted once, enqueueCleanupMapping called once', async () => {
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'mapping-1' }]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-1', 'mapping-1'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { deleted: string[]; skipped: string[] };
    expect(body.deleted).toEqual(['mapping-1']);
    expect(body.skipped).toEqual([]);
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledWith(expect.anything(), 'mapping-1', 'user-123');
  });

  it('skips mappings that are not owned or already deleted, deletes the rest', async () => {
    // This test also verifies the ownership predicate is present (IDOR hardening):
    // - UPDATE WHERE must include inArray(sourceCalendarId, subquery) → references source_calendar_id
    // - The subquery WHERE must reference user_id (eq(accounts.userId, userId))
    // Removing either predicate would make these assertions fail.
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');
    let callCount = 0;
    const capturedUpdateWhereArgs: unknown[] = [];
    const capturedSubqueryWhereArgs: unknown[] = [];

    // Subquery chain — capture the .where() arg to assert user_id scoping
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockImplementation((arg: unknown) => {
      capturedSubqueryWhereArgs.push(arg);
      return subChain;
    });

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((arg: unknown) => {
            capturedUpdateWhereArgs.push(arg);
            callCount++;
            // 1st call (mapping-1): owned → deleted; 2nd call (mapping-other): not owned → []
            return { returning: vi.fn().mockResolvedValue(callCount === 1 ? [{ id: 'mapping-1' }] : []) };
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-1', 'mapping-other'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { deleted: string[]; skipped: string[] };
    expect(body.deleted).toEqual(['mapping-1']);
    expect(body.skipped).toEqual(['mapping-other']);
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueCleanupMapping)).toHaveBeenCalledWith(expect.anything(), 'mapping-1', 'user-123');
    // UPDATE WHERE must include the inArray ownership predicate on source_calendar_id
    for (const whereArg of capturedUpdateWhereArgs) {
      expect(whereReferencesColumn(whereArg, 'source_calendar_id')).toBe(true);
    }
    // Subquery WHERE must scope to user_id — removing this lets any user's mapping match
    for (const subWhereArg of capturedSubqueryWhereArgs) {
      expect(whereReferencesColumn(subWhereArg, 'user_id')).toBe(true);
    }
  });

  it('returns 400 for an empty ids array', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [] }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when ids array exceeds 100 items', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);
    const ids = Array.from({ length: 101 }, (_, i) => `mapping-${i}`);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when ids is missing', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
  });

  it('returns 400 when ids contains non-string values', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-1', 123] }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns { deleted: [], skipped: [id] } when all mappings are non-owned', async () => {
    const { enqueueCleanupMapping } = await import('@calcloak/engine/sync/queue');
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);

    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-other'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { deleted: string[]; skipped: string[] };
    expect(body.deleted).toEqual([]);
    expect(body.skipped).toEqual(['mapping-other']);
    expect(vi.mocked(enqueueCleanupMapping)).not.toHaveBeenCalled();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/bulk-cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['mapping-1'] }),
    });

    expect(res.status).toBe(401);
  });
});

// ─── POST /v1/sync-mappings/:id/reset ─────────────────────────────────────

describe('POST /v1/sync-mappings/:id/reset', () => {
  const ownerRow = {
    id: 'mapping-1',
    accountUserId: 'user-123',
  };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 202 and enqueues a reset-mapping job when user owns the mapping', async () => {
    const { enqueueResetMapping } = await import('@calcloak/engine/sync/queue');
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([ownerRow])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/reset', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    const body = await res.json() as { message: string };
    expect(typeof body.message).toBe('string');
    expect(vi.mocked(enqueueResetMapping)).toHaveBeenCalledWith(expect.anything(), 'mapping-1', 'user-123');
  });

  it('returns 404 when mapping does not exist', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/nonexistent/reset', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 when mapping has been soft-deleted', async () => {
    // Soft-deleted row is filtered by isNull(syncMappings.deletedAt) → empty result
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-deleted/reset', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });

  it('returns 404 when mapping belongs to a different user (no 403 enumeration)', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([{ id: 'mapping-1', accountUserId: 'other-user' }])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/reset', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('does NOT soft-delete the mapping (no db.update or db.delete touching deletedAt)', async () => {
    const setArgs: unknown[][] = [];
    const mockSet = vi.fn().mockImplementation((...args: unknown[]) => {
      setArgs.push(args);
      return { where: vi.fn().mockResolvedValue(undefined) };
    });
    const mockUpdate = vi.fn().mockReturnValue({ set: mockSet });
    const mockDelete = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([ownerRow])),
      }),
      update: mockUpdate,
      delete: mockDelete,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/reset', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    // Route must not call db.update at all (no soft-delete via update)
    expect(mockUpdate).not.toHaveBeenCalled();
    // Route must not call db.delete at all (no hard-delete)
    expect(mockDelete).not.toHaveBeenCalled();
    // Belt-and-suspenders: if update was ever called, set() must not have received deletedAt
    for (const args of setArgs) {
      const setPayload = args[0] as Record<string, unknown> | undefined;
      expect(setPayload).not.toHaveProperty('deletedAt');
    }
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/reset', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });
});

// ─── Contract tests: response shapes ──────────────────────────────────────

describe('GET /v1/sync-mappings — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches SyncMappingResponse shape', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingDbRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as SyncMappingResponse[];
    expect(Array.isArray(body)).toBe(true);
    const mapping = body[0];
    expect(mapping).toBeDefined();
    expect(typeof mapping?.id).toBe('string');
    expect(typeof mapping?.sourceCalendar.id).toBe('string');
    expect(typeof mapping?.sourceCalendar.name).toBe('string');
    expect(typeof mapping?.sourceCalendar.accountEmail).toBe('string');
    expect(typeof mapping?.sourceCalendar.provider).toBe('string');
    expect(typeof mapping?.destinationCalendar.id).toBe('string');
    expect(typeof mapping?.bidirectional).toBe('boolean');
    expect(mapping?.lastSyncedAt === null || typeof mapping?.lastSyncedAt === 'string').toBe(true);
    expect(typeof mapping?.createdAt).toBe('string');
  });
});

describe('POST /v1/sync-mappings — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches SyncMappingResponse shape including lastSyncedAt: null for new mappings', async () => {
    const whereResult = vi.fn()
      .mockResolvedValueOnce([makeCalLookupRow(calOwnedByUser)])
      .mockResolvedValueOnce([makeCalLookupRow(calDestination)])
      .mockResolvedValue([]);
    const fromChain = {
      innerJoin: vi.fn().mockReturnValue({ where: whereResult }),
      where: whereResult,
    };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(fromChain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as SyncMappingResponse;
    expect(typeof body.id).toBe('string');
    expect(typeof body.sourceCalendar.id).toBe('string');
    expect(typeof body.sourceCalendar.name).toBe('string');
    expect(typeof body.sourceCalendar.accountEmail).toBe('string');
    expect(typeof body.sourceCalendar.provider).toBe('string');
    // reconnect identity guard needs the owning accountId on each side
    expect(body.sourceCalendar.accountId).toBe(calOwnedByUser.accountId);
    expect(body.destinationCalendar.accountId).toBe(calDestination.accountId);
    expect(typeof body.destinationCalendar.id).toBe('string');
    expect(typeof body.bidirectional).toBe('boolean');
    expect(body.lastSyncedAt).toBeNull();
    expect(typeof body.createdAt).toBe('string');
  });
});

describe('GET /v1/sync-mappings/:id/stats — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches MappingStatsResponse shape with serialized lastSyncAt', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        if (selectCallCount === 2) {
          return {
            from: vi.fn().mockReturnValue(makeChain([
              { totalRuns: 5, successfulRuns: 4 },
            ])),
          };
        }
        return {
          from: vi.fn().mockReturnValue(makeLimitChain([
            { startedAt: new Date('2026-03-10T10:00:00.000Z') },
          ])),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as MappingStatsResponse;
    expect(typeof body.totalRuns).toBe('number');
    expect(typeof body.successfulRuns).toBe('number');
    expect(typeof body.failedRuns).toBe('number');
    expect(body.successRate === null || typeof body.successRate === 'number').toBe(true);
    expect(body.lastSyncAt === null || typeof body.lastSyncAt === 'string').toBe(true);
  });
});

describe('GET /v1/sync-mappings/:id/history — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches SyncHistoryResponse shape with string timestamps', async () => {
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([mappingOwnerRow])) };
        }
        return { from: vi.fn().mockReturnValue(makeOffsetChain([historyEntry1])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as SyncHistoryResponse;
    expect(Array.isArray(body.history)).toBe(true);
    expect(typeof body.hasMore).toBe('boolean');
    expect(typeof body.offset).toBe('number');
    const entry = body.history[0];
    expect(entry).toBeDefined();
    expect(typeof entry?.id).toBe('string');
    expect(typeof entry?.startedAt).toBe('string');
    expect(typeof entry?.completedAt).toBe('string');
    expect(typeof entry?.durationMs).toBe('number');
    expect(typeof entry?.eventsProcessed).toBe('number');
    expect(entry?.errorSummary === null || typeof entry?.errorSummary === 'string').toBe(true);
  });
});

describe('GET /v1/sync/status — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches SyncStatusResponse shape', async () => {
    const whereResult = vi.fn().mockResolvedValue([
      { lastSyncedAt: '2026-03-10T10:00:00.000Z', accountStatus: 'active', accountEmail: 'user@example.com' },
    ]);
    const chain = makeChain(null, whereResult);
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(chain) }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/status', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as SyncStatusResponse;
    expect(body.lastRunAt === null || typeof body.lastRunAt === 'string').toBe(true);
    expect(typeof body.totalEventLinksCount).toBe('number');
    expect(Array.isArray(body.accountsNeedingReauth)).toBe(true);
  });
});

// ─── Soft-delete + atomic behavior ────────────────────────────────────────

describe('POST /v1/sync-mappings/:id/cleanup — atomic soft-delete', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls db.update with deletedAt as part of the atomic UPDATE and returns 202', async () => {
    let capturedSetArg: Record<string, unknown> | undefined;
    const subChain: Record<string, unknown> = {};
    subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
    subChain['where'] = vi.fn().mockReturnValue(subChain);
    const mockUpdate = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((arg: Record<string, unknown>) => {
        capturedSetArg = arg;
        return {
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'mapping-1' }]),
          }),
        };
      }),
    });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue(subChain) }),
      update: mockUpdate,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(202);
    expect(capturedSetArg?.['deletedAt']).toBeDefined();
    expect(typeof capturedSetArg?.['deletedAt']).toBe('string');
  });

  it('returns 404 when the atomic UPDATE returns empty (soft-deleted mapping)', async () => {
    const mockDb = makeCleanupMockDb([]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/cleanup', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });
});

// ─── Regression tests ─────────────────────────────────────────────────
// Verify that every read of sync_mappings / accounts that should only see live
// rows correctly ignores soft-deleted rows.

describe('history/stats return 404 for soft-deleted mapping via verifyMappingOwner (M.*)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('GET /v1/sync-mappings/:id/history returns 404 when ownership query returns empty', async () => {
    // verifyMappingOwner now includes isNull(syncMappings.deletedAt); no rows → 404.
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-deleted/history', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('GET /v1/sync-mappings/:id/stats returns 404 when ownership query returns empty', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-deleted/stats', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

// ─── GET /v1/sync/activity ────────────────────────────────────────────────

const activityHistoryEntry = {
  id: 'hist-act-1',
  syncMappingId: 'mapping-1',
  direction: 'forward',
  trigger: 'poll',
  eventsProcessed: 3,
  eventsCreated: 2,
  eventsUpdated: 1,
  eventsDeleted: 0,
  outcome: 'success',
  errorSummary: null,
  startedAt: new Date('2026-04-01T10:00:00.000Z'),
  completedAt: new Date('2026-04-01T10:00:05.000Z'),
  srcName: 'Personal Calendar',
  dstName: 'Work Calendar',
};

/** Chain ending at .offset() but also supporting innerJoin before where */
function makeActivityChain(finalResult: unknown): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  chain['innerJoin'] = vi.fn().mockReturnValue(chain);
  chain['where'] = vi.fn().mockReturnValue(chain);
  chain['orderBy'] = vi.fn().mockReturnValue(chain);
  chain['limit'] = vi.fn().mockReturnValue(chain);
  chain['offset'] = vi.fn().mockResolvedValue(finalResult);
  return chain;
}

/**
 * The activity route builds a subquery using db.select() before the count
 * and entries queries. The call order is:
 *   call 1: userMappingsSubquery = db.select({id}).from().innerJoin().innerJoin().where()
 *   call 2: count query = db.select({count}).from().where(inArray(col, subquery))
 *   call 3: entries query = db.select({...}).from().innerJoin()×4.where().orderBy().limit().offset()
 */
function makeActivityMockDb(countResult: unknown, entriesResult: unknown, overrides: Record<string, unknown> = {}) {
  // The subquery chain needs to not crash; .where() returns something non-thenable (the chain itself).
  // The count chain ends at .where() → resolves.
  // The entries chain ends at .offset() → resolves.
  let selectCallCount = 0;
  return makeMockDb({
    select: vi.fn().mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        // subquery: db.select({id}).from(syncMappings).innerJoin().innerJoin().where()
        // Must NOT resolve (it's used as a SQL value by inArray), so return a chain
        // where .where() returns the chain itself (non-thenable)
        const subChain: Record<string, unknown> = {};
        subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
        subChain['where'] = vi.fn().mockReturnValue(subChain); // non-thenable
        return { from: vi.fn().mockReturnValue(subChain) };
      }
      if (selectCallCount === 2) {
        // count query: .from(syncHistory).where(inArray(...)) → resolves
        return { from: vi.fn().mockReturnValue(makeChain(countResult)) };
      }
      // entries query: resolves at .offset()
      return { from: vi.fn().mockReturnValue(makeActivityChain(entriesResult)) };
    }),
    ...overrides,
  });
}

describe('GET /v1/sync/activity', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity');

    expect(res.status).toBe(401);
  });

  it('returns activity entries with mappingId, sourceName, destName, and durationMs', async () => {
    const mockDb = makeActivityMockDb([{ count: 1 }], [activityHistoryEntry]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as ActivityResponse;
    expect(body.total).toBe(1);
    expect(Array.isArray(body.activity)).toBe(true);
    const entry = body.activity[0];
    expect(entry).toBeDefined();
    expect(entry?.mappingId).toBe('mapping-1');
    expect(entry?.sourceName).toBe('Personal Calendar');
    expect(entry?.destName).toBe('Work Calendar');
    expect(entry?.durationMs).toBe(5000);
    expect(entry?.outcome).toBe('success');
  });

  it('returns empty activity array with total=0 when user has no history', async () => {
    const mockDb = makeActivityMockDb([{ count: 0 }], []);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as ActivityResponse;
    expect(body.total).toBe(0);
    expect(body.activity).toEqual([]);
  });

  it('respects limit and offset query params', async () => {
    const activityChain = makeActivityChain([]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          const subChain: Record<string, unknown> = {};
          subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
          subChain['where'] = vi.fn().mockReturnValue(subChain);
          return { from: vi.fn().mockReturnValue(subChain) };
        }
        if (selectCallCount === 2) {
          return { from: vi.fn().mockReturnValue(makeChain([{ count: 100 }])) };
        }
        return { from: vi.fn().mockReturnValue(activityChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity?limit=10&offset=20', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect((activityChain['limit'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(10);
    expect((activityChain['offset'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(20);
  });

  it('caps limit at 200', async () => {
    const activityChain = makeActivityChain([]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          const subChain: Record<string, unknown> = {};
          subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
          subChain['where'] = vi.fn().mockReturnValue(subChain);
          return { from: vi.fn().mockReturnValue(subChain) };
        }
        if (selectCallCount === 2) {
          return { from: vi.fn().mockReturnValue(makeChain([{ count: 0 }])) };
        }
        return { from: vi.fn().mockReturnValue(activityChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity?limit=500', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect((activityChain['limit'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(200);
  });

  it('clamps absurd offset to 100_000 (security: no deep index scan)', async () => {
    const activityChain = makeActivityChain([]);
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          const subChain: Record<string, unknown> = {};
          subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
          subChain['where'] = vi.fn().mockReturnValue(subChain);
          return { from: vi.fn().mockReturnValue(subChain) };
        }
        if (selectCallCount === 2) {
          return { from: vi.fn().mockReturnValue(makeChain([{ count: 0 }])) };
        }
        return { from: vi.fn().mockReturnValue(activityChain) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity?offset=2147483647', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect((activityChain['offset'] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(100_000);
  });

  it('coerces count string from DB to number (total is number, not string)', async () => {
    // postgres-js returns count() as a string; the handler must wrap with Number()
    const mockDb = makeActivityMockDb([{ count: '2' }], [activityHistoryEntry, activityHistoryEntry]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as ActivityResponse;
    expect(typeof body.total).toBe('number');
    expect(body.total).toBe(2);
  });

  it('excludes entries from another user — subquery WHERE references user_id column', async () => {
    // The userMappingsSubquery WHERE must contain eq(srcAcct.userId, userId) — which
    // references the user_id column. Removing that predicate would fail this test.
    let capturedSubqueryWhereArg: unknown = undefined;
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // subquery chain — capture the .where() argument
          const subChain: Record<string, unknown> = {};
          subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
          subChain['where'] = vi.fn().mockImplementation((arg: unknown) => {
            capturedSubqueryWhereArg = arg;
            return subChain; // non-thenable
          });
          return { from: vi.fn().mockReturnValue(subChain) };
        }
        if (selectCallCount === 2) {
          return { from: vi.fn().mockReturnValue(makeChain([{ count: 0 }])) };
        }
        return { from: vi.fn().mockReturnValue(makeActivityChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN }, // user-123
    });

    expect(res.status).toBe(200);
    expect(capturedSubqueryWhereArg).toBeDefined();
    // Must reference user_id — the cross-user scoping predicate
    expect(whereReferencesColumn(capturedSubqueryWhereArg, 'user_id')).toBe(true);
    // Must also reference deleted_at (isNull filter)
    expect(hasIsNullOnColumn(capturedSubqueryWhereArg, 'deleted_at')).toBe(true);

    // Negative control: a bare eq(col, val) without user_id doesn't pass user_id check
    const { eq: drizzleEq } = await import('drizzle-orm');
    const noUserIdPredicate = drizzleEq(syncMappingsTable.sourceCalendarId, 'x');
    expect(whereReferencesColumn(noUserIdPredicate, 'user_id')).toBe(false);
  });

  it('excludes entries from soft-deleted mappings — subquery WHERE has isNull(deleted_at)', async () => {
    // The userMappingsSubquery WHERE must contain isNull(syncMappings.deletedAt).
    // Removing that predicate would fail this test.
    let capturedSubqueryWhereArg: unknown = undefined;
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          const subChain: Record<string, unknown> = {};
          subChain['innerJoin'] = vi.fn().mockReturnValue(subChain);
          subChain['where'] = vi.fn().mockImplementation((arg: unknown) => {
            capturedSubqueryWhereArg = arg;
            return subChain;
          });
          return { from: vi.fn().mockReturnValue(subChain) };
        }
        if (selectCallCount === 2) {
          return { from: vi.fn().mockReturnValue(makeChain([{ count: 0 }])) };
        }
        return { from: vi.fn().mockReturnValue(makeActivityChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect(capturedSubqueryWhereArg).toBeDefined();
    // Must include isNull(deletedAt) — the soft-delete guard
    expect(hasIsNullOnColumn(capturedSubqueryWhereArg, 'deleted_at')).toBe(true);
    // Must also scope to user (belt-and-suspenders: both predicates present)
    expect(whereReferencesColumn(capturedSubqueryWhereArg, 'user_id')).toBe(true);

    // Positive control for whereReferencesColumn on user_id
    const { eq: drizzleEq } = await import('drizzle-orm');
    const withUserIdPredicate = drizzleEq(syncMappingsTable.sourceCalendarId, 'user_id_value');
    // sourceCalendarId column name is 'source_calendar_id', not 'user_id' — negative
    expect(whereReferencesColumn(withUserIdPredicate, 'user_id')).toBe(false);
  });
});

// ─── POST /v1/sync-mappings/:id/pause ────────────────────────────────────

describe('POST /v1/sync-mappings/:id/pause', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const pauseOwnerRow = {
    id: 'mapping-1',
    pausedAt: null,
    accountUserId: 'user-123',
  };

  it('pauses an active mapping — 200 ok', async () => {
    const mockUpdate = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: '2026-01-01T00:00:00.000Z' }]),
        returning: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: '2026-01-01T00:00:00.000Z' }]),
      }),
    });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([pauseOwnerRow])),
      }),
      update: mockUpdate,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/pause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
  });

  it('returns 200 no-op when mapping is already paused (idempotent)', async () => {
    const alreadyPausedRow = { ...pauseOwnerRow, pausedAt: '2026-01-01T00:00:00.000Z' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([alreadyPausedRow])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/pause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['message']).toContain('already paused');
  });

  it('returns 404 when mapping does not exist or is soft-deleted', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/unknown/pause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });

  it('returns 404 when mapping belongs to a different user (security: no ID enumeration)', async () => {
    const otherUserRow = { ...pauseOwnerRow, accountUserId: 'other-user' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([otherUserRow])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/pause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 401 without auth token', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/pause', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });
});

// ─── POST /v1/sync-mappings/:id/unpause ──────────────────────────────────

describe('POST /v1/sync-mappings/:id/unpause', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const pausedOwnerRow = {
    id: 'mapping-1',
    pausedAt: '2026-01-01T00:00:00.000Z',
    accountUserId: 'user-123',
  };

  it('unpauses a paused mapping — 200 ok and enqueues sync', async () => {
    mockEnqueueCalendarSync.mockClear();
    const mockUpdate = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: null }]),
        returning: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: null }]),
      }),
    });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([pausedOwnerRow])),
      }),
      update: mockUpdate,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/unpause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    expect(mockEnqueueCalendarSync).toHaveBeenCalledOnce();
    const firstCall = (mockEnqueueCalendarSync.mock.calls as unknown as Array<[string, string, { trigger: string }]>)[0];
    expect(firstCall?.[2]?.['trigger']).toBe('manual');
  });

  it('returns 200 no-op when mapping is already active (idempotent)', async () => {
    const activeRow = { id: 'mapping-1', pausedAt: null, accountUserId: 'user-123' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([activeRow])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/unpause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body['message']).toContain('already active');
  });

  it('returns 404 when mapping does not exist or is soft-deleted', async () => {
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/unknown/unpause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });

  it('returns 404 when mapping belongs to a different user (security: no ID enumeration)', async () => {
    const otherUserRow = { ...pausedOwnerRow, accountUserId: 'other-user' };
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([otherUserRow])),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/unpause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 200 even when enqueueCalendarSync fails (non-fatal)', async () => {
    mockEnqueueCalendarSync.mockRejectedValueOnce(new Error('Redis unavailable'));
    const mockUpdate = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: null }]),
        returning: vi.fn().mockResolvedValue([{ id: 'mapping-1', pausedAt: null }]),
      }),
    });
    const mockDb = makeMockDb({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(makeChain([pausedOwnerRow])),
      }),
      update: mockUpdate,
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/unpause', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { message: string };
    expect(body.message).toContain('unpaused');
  });

  it('returns 401 without auth token', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/unpause', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });
});

// ─── GET /v1/sync-mappings — pausedAt in response ────────────────────────

describe('GET /v1/sync-mappings — pausedAt field in response', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('includes pausedAt: null for active mappings', async () => {
    const rowWithPausedAt = { ...mappingDbRow, pausedAt: null };
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([rowWithPausedAt])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    expect(body[0]?.['pausedAt']).toBeNull();
  });

  it('includes pausedAt ISO string for paused mappings', async () => {
    const pausedAt = '2026-01-15T10:00:00.000Z';
    const rowWithPausedAt = { ...mappingDbRow, pausedAt };
    let selectCallCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return { from: vi.fn().mockReturnValue(makeChain([rowWithPausedAt])) };
        }
        return { from: vi.fn().mockReturnValue(makeLimitChain([])) };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>[];
    expect(body[0]?.['pausedAt']).toBe(pausedAt);
  });
});

// ─── GET /v1/sync/activity — contract ────────────────────────────────────

describe('GET /v1/sync/activity — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches ActivityResponse shape', async () => {
    const mockDb = makeActivityMockDb([{ count: 1 }], [activityHistoryEntry]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync/activity', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as ActivityResponse;
    expect(typeof body.total).toBe('number');
    expect(Array.isArray(body.activity)).toBe(true);
    const entry = body.activity[0];
    expect(entry).toBeDefined();
    expect(typeof entry?.id).toBe('string');
    expect(typeof entry?.mappingId).toBe('string');
    expect(typeof entry?.sourceName).toBe('string');
    expect(typeof entry?.destName).toBe('string');
    expect(typeof entry?.startedAt).toBe('string');
    expect(typeof entry?.completedAt).toBe('string');
    expect(typeof entry?.durationMs).toBe('number');
    expect(typeof entry?.eventsProcessed).toBe('number');
    expect(entry?.errorSummary === null || typeof entry?.errorSummary === 'string').toBe(true);
  });
});

// ─── POST /v1/sync-mappings/:id/repoint ───────────────────────────────────────

describe('POST /v1/sync-mappings/:id/repoint', () => {
  // Ownership row returned by the first DB query (includes old triple and pause state)
  const ownerRow = {
    id: 'mapping-1',
    accountUserId: 'user-123',
    sourceCalendarId: 'cal-1',
    destinationCalendarId: 'cal-2',
    bidirectional: false,
    pausedReason: null,
  };

  // Calendar lookup rows used by validateMappingCalendars
  const newSrcLookup = makeCalLookupRow({ ...calOwnedByUser, id: 'cal-new-src' });
  const newDstLookup = makeCalLookupRow({ ...calDestination, id: 'cal-new-dst' });

  function makeRepointMockDb(
    ownerResult: unknown[],
    validationResults: unknown[][] = [[newSrcLookup], [newDstLookup], [], []],
  ) {
    let selectCallCount = 0;
    return makeMockDb({
      select: vi.fn().mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // Ownership query
          return { from: vi.fn().mockReturnValue(makeChain(ownerResult)) };
        }
        const idx = selectCallCount - 2;
        const result = validationResults[idx] ?? [];
        return { from: vi.fn().mockReturnValue(makeChain(result)) };
      }),
    });
  }

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    mockEnqueueRepointMapping.mockClear();
    mockPauseSyncMapping.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 404 when mapping is not found (not owned / deleted)', async () => {
    const mockDb = makeRepointMockDb([]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 when mapping belongs to a different user (no 403 enumeration)', async () => {
    const mockDb = makeRepointMockDb([{ ...ownerRow, accountUserId: 'other-user' }]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 200 no-op when the triple is unchanged', async () => {
    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    // Same triple as ownerRow (cal-1, cal-2, bidirectional=false)
    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-1', destinationCalendarId: 'cal-2', bidirectional: false }),
    });

    expect(res.status).toBe(200);
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
  });

  it('returns 400 DESTINATION_CALENDAR_READ_ONLY when new destination is read-only', async () => {
    const readOnlyDstLookup = makeCalLookupRow({ ...calReadOnly, id: 'cal-new-dst' });
    const mockDb = makeRepointMockDb([ownerRow], [[newSrcLookup], [readOnlyDstLookup], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('DESTINATION_CALENDAR_READ_ONLY');
  });

  it('returns 400 SOURCE_CALENDAR_NO_EVENT_ACCESS when new source is freeBusyReader', async () => {
    const freeBusySrcLookup = makeCalLookupRow({ ...calFreeBusy, id: 'cal-new-src' });
    const mockDb = makeRepointMockDb([ownerRow], [[freeBusySrcLookup], [newDstLookup], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SOURCE_CALENDAR_NO_EVENT_ACCESS');
  });

  it('returns 409 CONFLICT when forward duplicate exists (excluding self)', async () => {
    // Forward dup check returns an existing mapping
    const existingMapping = { id: 'other-mapping' };
    const mockDb = makeRepointMockDb([ownerRow], [[newSrcLookup], [newDstLookup], [existingMapping], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('CONFLICT');
  });

  it('returns 409 REVERSE_MAPPING_EXISTS when reverse duplicate exists (excluding self)', async () => {
    // Reverse dup check returns a mapping
    const reverseMapping = { id: 'reverse-mapping', bidirectional: false };
    const mockDb = makeRepointMockDb([ownerRow], [[newSrcLookup], [newDstLookup], [], [reverseMapping]]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('REVERSE_MAPPING_EXISTS');
  });

  it('returns 202 and enqueues repoint job on success', async () => {
    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(202);
    const body = await res.json() as { message: string };
    expect(typeof body.message).toBe('string');
    expect(mockEnqueueRepointMapping).toHaveBeenCalledOnce();
  });

  it('pauses the mapping before enqueuing the repoint job', async () => {
    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(mockPauseSyncMapping).toHaveBeenCalledWith('mapping-1', 'user');
  });

  it('enqueues repoint job with old + new triple', async () => {
    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst', bidirectional: true }),
    });

    expect(mockEnqueueRepointMapping).toHaveBeenCalledOnce();
    const [, params] = (mockEnqueueRepointMapping.mock.calls as unknown as [unknown, Record<string, unknown>][])[0] ?? [];
    expect(params?.['syncMappingId']).toBe('mapping-1');
    expect(params?.['oldSourceCalendarId']).toBe('cal-1');
    expect(params?.['oldDestinationCalendarId']).toBe('cal-2');
    expect(params?.['oldBidirectional']).toBe(false);
    expect(params?.['newSourceCalendarId']).toBe('cal-new-src');
    expect(params?.['newDestinationCalendarId']).toBe('cal-new-dst');
    expect(params?.['newBidirectional']).toBe(true);
  });

  it('returns 401 without auth token', async () => {
    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(401);
  });

  it('returns 409 when mapping is paused with reason safety_threshold', async () => {
    const mockDb = makeRepointMockDb([{ ...ownerRow, pausedReason: 'safety_threshold' }]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; message: string } };
    // Distinct from CONFLICT (used for the duplicate-calendar-pair case below) so clients
    // can tell the two 409 causes apart — see MAPPING_PAUSED in errorHandler.ts.
    expect(body.error.code).toBe('MAPPING_PAUSED');
    expect(body.error.message).toContain('Resolve the paused state');
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });

  it('returns 409 when mapping is paused with reason permission_lost', async () => {
    const mockDb = makeRepointMockDb([{ ...ownerRow, pausedReason: 'permission_lost' }]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('MAPPING_PAUSED');
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });

  it('allows repoint when mapping is paused with reason user', async () => {
    const mockDb = makeRepointMockDb([{ ...ownerRow, pausedReason: 'user' }]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(202);
    expect(mockEnqueueRepointMapping).toHaveBeenCalledOnce();
  });

  it('returns 503 and unpauses mapping when enqueue throws', async () => {
    mockEnqueueRepointMapping.mockRejectedValueOnce(new Error('Redis connection failed'));

    const mockDb = makeRepointMockDb([ownerRow]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(503);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
    // Mapping must have been paused then unpaused
    expect(mockPauseSyncMapping).toHaveBeenCalledWith('mapping-1', 'user');
    expect(mockUnpauseSyncMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('returns 404 when new source calendar belongs to a different user (IDOR)', async () => {
    // newSrcLookup points to another user's calendar
    const otherUserSrcLookup = makeCalLookupRow({ ...calOtherUser, id: 'cal-new-src' });
    const mockDb = makeRepointMockDb([ownerRow], [[otherUserSrcLookup], [newDstLookup], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });

  it('returns 403 when new destination calendar belongs to a different user (IDOR)', async () => {
    // newDstLookup points to another user's calendar
    const otherUserDstLookup = makeCalLookupRow({ ...calOtherUser, id: 'cal-new-dst', accessRole: 'writer' });
    const mockDb = makeRepointMockDb([ownerRow], [[newSrcLookup], [otherUserDstLookup], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });

  it('returns 404 when new source calendar is soft-deleted', async () => {
    // Calendar not found because calendars.deletedAt IS NOT NULL (excluded from query)
    const mockDb = makeRepointMockDb([ownerRow], [[], [newDstLookup], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });

  it('returns 404 when new destination calendar is soft-deleted', async () => {
    // Calendar not found because calendars.deletedAt IS NOT NULL (excluded from query)
    const mockDb = makeRepointMockDb([ownerRow], [[newSrcLookup], [], [], []]);
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/sync-mappings/mapping-1/repoint', {
      method: 'POST',
      headers: { 'Authorization': FAKE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceCalendarId: 'cal-new-src', destinationCalendarId: 'cal-new-dst' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(mockEnqueueRepointMapping).not.toHaveBeenCalled();
  });
});
