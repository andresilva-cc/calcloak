import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock db/index.js so the module can load without DATABASE_URL env var
vi.mock('../db/index.js', () => ({ db: {} }));

// Mock crypto so the module can load without ENCRYPTION_KEY env var
vi.mock('../lib/crypto.js', () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace('encrypted:', '')),
}));

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import type * as schema from '../db/schema.js';
import type { createRepository } from '../db/repository.js';
import { createMockCalendarProvider } from '../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../providers/types.js';
import type { Account } from '../db/schema.js';
import { createTestSetup, makeEvent } from '../sync/__tests__/helpers.js';
import { runOrphanCleanup, sweepAllUsers } from '../cleanup-orphans.js';
import type { ProviderFactory } from '../cleanup-orphans.js';

// fakeDb stands in for the Postgres DB in unit tests.
// sweepAllUsers only passes it through to buildProvider, which is fully mocked.
const fakeDb = null as unknown as PostgresJsDatabase<typeof schema>;

// ---------------------------------------------------------------------------
// runOrphanCleanup — throttle smoke test
// ---------------------------------------------------------------------------

describe('runOrphanCleanup (throttle)', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let syncMappingId: string;
  let calendarExternalId: string;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();

    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'test@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: 9999999999,
      userId: 'user-1',
      providerAccountId: 'oid-1',
      providerTenantId: '',
    });

    calendarExternalId = 'cal-ext-1';
    const dstCal = await repo.upsertCalendar({ accountId: account.id, externalId: calendarExternalId, name: 'Dest' });
    const srcCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'src-ext-1', name: 'Src' });
    const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
    syncMappingId = mapping.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls deleteBusyBlock for each orphan with a setTimeout between them', async () => {
    const delays: number[] = [];
    const origSetTimeout = global.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
      delays.push(delay);
      return origSetTimeout(fn, 0);
    });

    // Create a link for ev1 so it is NOT an orphan; ev2 + ev3 are orphans
    await repo.createEventLink({
      syncMappingId,
      sourceEventId: 'src-ev1',
      destinationEventId: 'ev1',
      sourceStart: '2026-01-01T10:00:00Z',
      sourceEnd: '2026-01-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({ id: 'ev1', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', isCalcloakManaged: true }),
      makeEvent({ id: 'ev3', isCalcloakManaged: true }),
    ]);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const userAccounts = await repo.getAccountsByUserId('user-1');
    const dstCalId = (await repo.getCalendarsByAccountId(userAccounts[0]!.id))
      .find(c => c.externalId === calendarExternalId)!.id;

    const result = await runOrphanCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      dstCalId,
      { dryRun: false },
    );

    // ev1 has a link → not orphan; ev2 + ev3 are orphans
    expect(result.orphans).toBe(2);
    expect(result.deleted).toBe(2);
    // Throttle fires between deletes (not before the first one)
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBe(100);
  });

  it('dry-run: no deleteBusyBlock calls, no throttle delays', async () => {
    const delays: number[] = [];
    const origSetTimeout = global.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
      delays.push(delay);
      return origSetTimeout(fn, 0);
    });

    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({ id: 'ev1', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', isCalcloakManaged: true }),
    ]);

    const userAccounts = await repo.getAccountsByUserId('user-1');
    const dstCalId = (await repo.getCalendarsByAccountId(userAccounts[0]!.id))
      .find(c => c.externalId === calendarExternalId)!.id;

    const result = await runOrphanCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      dstCalId,
      { dryRun: true },
    );

    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    // Dry-run returns early before the delete loop → no throttle
    expect(delays).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// sweepAllUsers
// ---------------------------------------------------------------------------

describe('sweepAllUsers', () => {
  let repo: ReturnType<typeof createRepository>;
  let store: ReturnType<typeof createTestSetup>['store'];
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;

  beforeEach(() => {
    const setup = createTestSetup();
    repo = setup.repo;
    store = setup.store;
    mockProvider = createMockCalendarProvider();
    mockProvider.listManagedEvents.mockResolvedValue([]);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Seed a user+account+calendar directly into the mock store with explicit accessRole. */
  function seedUserInStore(opts: {
    userId: string;
    accountId?: string;
    calendarExternalId?: string;
    accessRole?: string | null;
  }) {
    const userId = opts.userId;
    const accountId = opts.accountId ?? randomUUID();
    const calendarId = randomUUID();
    const now = new Date().toISOString();

    const account: Account = {
      id: accountId,
      userId,
      provider: 'google',
      email: `${userId}@example.com`,
      accessToken: 'tok',
      refreshToken: 'ref',
      tokenExpiry: 9999999999,
      status: 'active',
      providerAccountId: `oid-${userId}`,
      providerTenantId: '',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    store.accounts.set(accountId, account);
    store.calendars.set(calendarId, {
      id: calendarId,
      accountId,
      externalId: opts.calendarExternalId ?? `ext-${userId}`,
      name: 'Cal',
      // accessRole defaults to 'owner' unless explicitly set (including null)
      accessRole: opts.accessRole !== undefined ? opts.accessRole : 'owner',
      isWritable: null,
      calendarKind: null,
      syncToken: null,
      lastSyncedAt: null,
      createdAt: now,
      deletedAt: null,
      pollPageToken: null,
      consecutiveListFailures: 0,
      consecutive403Failures: 0,
      consecutiveDeltaFailures: 0,
    });

    return { account, calendarId };
  }

  it('visits all users writable calendars and accumulates results', async () => {
    seedUserInStore({ userId: 'u1', calendarExternalId: 'cal-u1', accessRole: 'owner' });
    seedUserInStore({ userId: 'u2', calendarExternalId: 'cal-u2', accessRole: 'writer' });

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.usersScanned).toBe(2);
    expect(summary.calendarsScanned).toBe(2);
    // buildProvider called once per account (one account per user)
    expect(buildProvider).toHaveBeenCalledTimes(2);
    // listManagedEvents called once per writable calendar
    expect(mockProvider.listManagedEvents).toHaveBeenCalledTimes(2);
  });

  it('skips non-writable calendars (reader role)', async () => {
    seedUserInStore({ userId: 'u1', calendarExternalId: 'cal-reader', accessRole: 'reader' });
    seedUserInStore({ userId: 'u2', calendarExternalId: 'cal-owner', accessRole: 'owner' });

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    // Only u2's calendar is writable
    expect(summary.calendarsScanned).toBe(1);
    expect(buildProvider).toHaveBeenCalledTimes(1);
    expect(mockProvider.listManagedEvents).toHaveBeenCalledWith({ calendarId: 'cal-owner' });
  });

  it('skips calendars with null accessRole', async () => {
    seedUserInStore({ userId: 'u1', calendarExternalId: 'cal-null', accessRole: null });

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.calendarsScanned).toBe(0);
    expect(buildProvider).not.toHaveBeenCalled();
  });

  it('deletes only orphaned events (events without a corresponding EventLink)', async () => {
    const { account, calendarId } = seedUserInStore({
      userId: 'u1',
      calendarExternalId: 'cal-u1',
      accessRole: 'owner',
    });

    // Create a src calendar and a sync mapping + event link for ev1 (not an orphan)
    const srcCalId = randomUUID();
    store.calendars.set(srcCalId, {
      id: srcCalId,
      accountId: account.id,
      externalId: 'src-cal-u1',
      name: 'Src',
      accessRole: 'reader',
      isWritable: null,
      calendarKind: null,
      syncToken: null,
      lastSyncedAt: null,
      createdAt: new Date().toISOString(),
      deletedAt: null,
      pollPageToken: null,
      consecutiveListFailures: 0,
      consecutive403Failures: 0,
      consecutiveDeltaFailures: 0,
    });

    const mapping = await repo.upsertSyncMapping(srcCalId, calendarId);
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'src-ev1',
      destinationEventId: 'ev1',
      sourceStart: '2026-01-01T10:00:00Z',
      sourceEnd: '2026-01-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    // Provider returns ev1 (has link → not orphan) and ev2 (orphan)
    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({ id: 'ev1', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', isCalcloakManaged: true }),
    ]);

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.totalFound).toBe(2);
    expect(summary.totalOrphans).toBe(1);
    expect(summary.totalDeleted).toBe(1);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({ calendarId: 'cal-u1', eventId: 'ev2' });
  });

  it('treats an event as orphan when its only event link belongs to a soft-deleted mapping', async () => {
    const { account, calendarId } = seedUserInStore({
      userId: 'u1',
      calendarExternalId: 'cal-u1',
      accessRole: 'owner',
    });

    const srcCalId = randomUUID();
    store.calendars.set(srcCalId, {
      id: srcCalId,
      accountId: account.id,
      externalId: 'src-cal-u1',
      name: 'Src',
      accessRole: 'reader',
      isWritable: null,
      calendarKind: null,
      syncToken: null,
      lastSyncedAt: null,
      createdAt: new Date().toISOString(),
      deletedAt: null,
      pollPageToken: null,
      consecutiveListFailures: 0,
      consecutive403Failures: 0,
      consecutiveDeltaFailures: 0,
    });

    // Create a mapping + event link, then soft-delete the mapping
    const mapping = await repo.upsertSyncMapping(srcCalId, calendarId);
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'src-ev1',
      destinationEventId: 'ev1',
      sourceStart: '2026-01-01T10:00:00Z',
      sourceEnd: '2026-01-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });
    await repo.softDeleteSyncMapping(mapping.id);

    // ev1's only link belongs to the soft-deleted mapping — must be treated as orphan
    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({ id: 'ev1', isCalcloakManaged: true }),
    ]);

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.totalFound).toBe(1);
    expect(summary.totalOrphans).toBe(1);
    expect(summary.totalDeleted).toBe(1);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({ calendarId: 'cal-u1', eventId: 'ev1' });
  });

  it('respects dry-run: never calls deleteBusyBlock', async () => {
    seedUserInStore({ userId: 'u1', calendarExternalId: 'cal-u1', accessRole: 'owner' });

    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({ id: 'ev1', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', isCalcloakManaged: true }),
    ]);

    const buildProvider: ProviderFactory = vi.fn().mockResolvedValue(
      mockProvider as unknown as CalendarProvider,
    );

    const summary = await sweepAllUsers(fakeDb, { dryRun: true }, repo, buildProvider);

    expect(summary.totalFound).toBe(2);
    expect(summary.totalOrphans).toBe(2);
    expect(summary.totalDeleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });

  it('tolerates a failing account and continues to the next one', async () => {
    seedUserInStore({ userId: 'u1', calendarExternalId: 'cal-u1', accessRole: 'owner' });
    seedUserInStore({ userId: 'u2', calendarExternalId: 'cal-u2', accessRole: 'owner' });

    const buildProvider: ProviderFactory = vi.fn()
      // u1's account fails auth
      .mockRejectedValueOnce(new Error('NeedsReauthError'))
      // u2's account succeeds
      .mockResolvedValueOnce(mockProvider as unknown as CalendarProvider);

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.usersScanned).toBe(2);
    // u1 failed auth → its calendar was never scanned; u2 succeeded
    expect(summary.calendarsScanned).toBe(1);
    expect(mockProvider.listManagedEvents).toHaveBeenCalledOnce();
    expect(mockProvider.listManagedEvents).toHaveBeenCalledWith({ calendarId: 'cal-u2' });
  });

  it('returns zero summary when there are no users', async () => {
    const buildProvider: ProviderFactory = vi.fn();

    const summary = await sweepAllUsers(fakeDb, { dryRun: false }, repo, buildProvider);

    expect(summary.usersScanned).toBe(0);
    expect(summary.calendarsScanned).toBe(0);
    expect(summary.totalOrphans).toBe(0);
    expect(buildProvider).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// repo.getAllUserIds (via mock repo from helpers)
// ---------------------------------------------------------------------------

describe('repo.getAllUserIds', () => {
  it('returns distinct user ids regardless of account state', async () => {
    const { repo } = createTestSetup();

    await repo.upsertAccount({
      userId: 'user-a',
      provider: 'google',
      email: 'a@example.com',
      accessToken: 'tok',
      refreshToken: 'ref',
      tokenExpiry: 9999,
      providerAccountId: 'oid-a',
      providerTenantId: '',
    });
    // Second account for same user — should NOT double-count the user
    await repo.upsertAccount({
      userId: 'user-a',
      provider: 'microsoft',
      email: 'a@ms.com',
      accessToken: 'tok2',
      refreshToken: 'ref2',
      tokenExpiry: 9999,
      providerAccountId: 'oid-a-ms',
      providerTenantId: 'tenant-a',
    });
    await repo.upsertAccount({
      userId: 'user-b',
      provider: 'google',
      email: 'b@example.com',
      accessToken: 'tok3',
      refreshToken: 'ref3',
      tokenExpiry: 9999,
      providerAccountId: 'oid-b',
      providerTenantId: '',
    });

    const ids = await repo.getAllUserIds();
    expect(ids).toHaveLength(2);
    expect(ids).toContain('user-a');
    expect(ids).toContain('user-b');
  });

  it('returns user id even when their only account is soft-deleted', async () => {
    const { repo, store } = createTestSetup();

    const account = await repo.upsertAccount({
      userId: 'user-c',
      provider: 'google',
      email: 'c@example.com',
      accessToken: 'tok',
      refreshToken: 'ref',
      tokenExpiry: 9999,
      providerAccountId: 'oid-c',
      providerTenantId: '',
    });
    // Soft-delete the account directly in the store (mirrors production disconnect flow)
    store.accounts.set(account.id, { ...account, deletedAt: new Date().toISOString() });

    const ids = await repo.getAllUserIds();
    expect(ids).toContain('user-c');
  });

  it('returns empty array when no accounts exist', async () => {
    const { repo } = createTestSetup();
    const ids = await repo.getAllUserIds();
    expect(ids).toHaveLength(0);
  });
});
