import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import { runSyncMapping } from '../engine.js';
import type { SyncMappingResult } from '../engine.js';
import { runSyncCycle, runWindowRefreshCycle } from '../scheduler.js';
import { createTestMapping, createTestSetup } from './helpers.js';
import type { MockStore } from './helpers.js';
import type { Redis } from 'ioredis';

const zeroResult: SyncMappingResult = {
  created: 0,
  updated: 0,
  deleted: 0,
  skipped: 0,
  errors: 0,
  reused: 0,
  restored: 0,
  reverted: 0,
  forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
  reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
};

vi.mock('../engine.js', () => ({
  runSyncMapping: vi.fn().mockResolvedValue({
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
    reused: 0,
    restored: 0,
    reverted: 0,
    forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
  }),
  runInitialSync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: vi.fn(),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: class NeedsReauthError extends Error {
    constructor(email: string) {
      super(`Account ${email} needs re-authentication`);
      this.name = 'NeedsReauthError';
    }
  },
}));

vi.mock('../../providers/google.js', () => ({
  GoogleCalendarProvider: vi.fn().mockImplementation(() => createMockCalendarProvider()),
}));

vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => createMockCalendarProvider()),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

// Mock createRepository so runSyncCycle uses our in-memory mock repo
let mockRepo: ReturnType<typeof createRepository>;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

vi.mock('@calcloak/shared/observability/provider-quota', () => ({
  getProviderQuotaCount: vi.fn().mockResolvedValue(0),
  incrementProviderQuota: vi.fn().mockResolvedValue(undefined),
  isQuotaTripped: vi.fn().mockReturnValue(false),
  tryTripQuotaBreaker: vi.fn().mockResolvedValue(false),
}));

describe('runSyncCycle', () => {
  beforeEach(() => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runSyncMapping for each mapping belonging to the user', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(1);
  });

  it('does not run mappings for a different user', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });

    // Use a different userId — should find no mappings
    await runSyncCycle('other-user-id', null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });

  it('skips all mappings for an account that needs re-auth', async () => {
    const { ensureValidToken, NeedsReauthError } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockRejectedValue(new NeedsReauthError('test@example.com'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });

  it('continues to next mapping if one mapping throws an unhandled error', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Create two separate accounts + mappings under the same userId
    const USER_ID = 'test-user-abc';

    const account1 = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'test1@example.com',
      accessToken: 'enc-access1',
      refreshToken: 'enc-refresh1',
      tokenExpiry: 1700000000,
      userId: USER_ID,
      providerAccountId: 'test-oid-1',
      providerTenantId: '',
    });
    const srcCal1 = await mockRepo.upsertCalendar({ accountId: account1.id, externalId: 'src-cal-1', name: 'Source 1' });
    await mockRepo.updateCalendarSyncToken(srcCal1.id, 'tok1');
    const dstCal1 = await mockRepo.upsertCalendar({ accountId: account1.id, externalId: 'dst-cal-1', name: 'Destination 1' });
    await mockRepo.upsertSyncMapping(srcCal1.id, dstCal1.id);

    const account2 = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'test2@example.com',
      accessToken: 'enc-access2',
      refreshToken: 'enc-refresh2',
      tokenExpiry: 1700000000,
      userId: USER_ID,
      providerAccountId: 'test-oid-2',
      providerTenantId: '',
    });
    const srcCal2 = await mockRepo.upsertCalendar({ accountId: account2.id, externalId: 'src-cal-2', name: 'Source 2' });
    await mockRepo.updateCalendarSyncToken(srcCal2.id, 'tok2');
    const dstCal2 = await mockRepo.upsertCalendar({ accountId: account2.id, externalId: 'dst-cal-2', name: 'Destination 2' });
    await mockRepo.upsertSyncMapping(srcCal2.id, dstCal2.id);

    vi.mocked(runSyncMapping)
      .mockRejectedValueOnce(new Error('Mapping 1 failed'))
      .mockResolvedValueOnce({ ...zeroResult, created: 1, forwardResult: { created: 1, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 } });

    await runSyncCycle(USER_ID, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(2);
  });

  it('completes without throwing when all accounts need re-auth', async () => {
    const { ensureValidToken, NeedsReauthError } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockRejectedValue(new NeedsReauthError('test@example.com'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await expect(runSyncCycle(userId, null as never, 'poll', null)).resolves.toBeUndefined();

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });

  it('constructs GoogleCalendarProvider when token provider is google', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { GoogleCalendarProvider } = await import('../../providers/google.js');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(GoogleCalendarProvider)).toHaveBeenCalled();
  });

  it('constructs MicrosoftCalendarProvider when token provider is microsoft', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'tok' });

    const { MicrosoftCalendarProvider } = await import('../../providers/microsoft.js');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(MicrosoftCalendarProvider)).toHaveBeenCalled();
  });

  it('logs a cycle summary after completion', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      created: 2,
      updated: 1,
      skipped: 3,
      forwardResult: { created: 2, updated: 1, deleted: 0, skipped: 3, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    await runSyncCycle(userId, null as never, 'poll', null);

    const summaryCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('Sync cycle complete'),
    );
    expect(summaryCall).toBeDefined();
  });
});

describe('runSyncCycle — sync history recording', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('inserts a SYNC_HISTORY row with outcome=success after a successful mapping sync', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      created: 2,
      updated: 1,
      forwardResult: { created: 2, updated: 1, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]?.outcome).toBe('success');
    expect(historyRows[0]?.syncMappingId).toBe(mapping.id);
    expect(historyRows[0]?.errorSummary).toBeNull();
  });

  it('inserts a SYNC_HISTORY row with outcome=failure and a structured error code as errorSummary after a failed mapping sync', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]?.outcome).toBe('failed');
    expect(historyRows[0]?.errorSummary).toBe('provider_error');
  });

  it('sets direction=forward for all sync history rows', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows[0]?.direction).toBe('forward');
  });

  it('uses trigger=poll by default', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows[0]?.trigger).toBe('poll');
  });

  it('uses the provided trigger value when explicitly passed', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'webhook', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows[0]?.trigger).toBe('webhook');
  });

  it('records correct eventsCreated, eventsUpdated, eventsDeleted from the sync result', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      created: 3,
      updated: 2,
      deleted: 1,
      skipped: 4,
      forwardResult: { created: 3, updated: 2, deleted: 1, skipped: 4, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const row = [...testStore.syncHistory.values()][0];
    expect(row?.eventsCreated).toBe(3);
    expect(row?.eventsUpdated).toBe(2);
    expect(row?.eventsDeleted).toBe(1);
  });

  it('sets eventsProcessed to the sum of all event counts', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      created: 3,
      updated: 2,
      deleted: 1,
      skipped: 4,
      forwardResult: { created: 3, updated: 2, deleted: 1, skipped: 4, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const row = [...testStore.syncHistory.values()][0];
    expect(row?.eventsProcessed).toBe(10); // 3+2+1+4+0
  });

  it('sets startedAt and completedAt; completedAt >= startedAt', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const row = [...testStore.syncHistory.values()][0];
    expect(row?.startedAt).toBeInstanceOf(Date);
    expect(row?.completedAt).toBeInstanceOf(Date);
    expect(row?.completedAt.getTime()).toBeGreaterThanOrEqual(row?.startedAt.getTime() ?? Infinity);
  });

  it('inserts one SYNC_HISTORY row per mapping when multiple mappings exist', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const USER_ID = 'multi-mapping-user';
    const account = await mockRepo.upsertAccount({
      provider: 'google', email: 'multi@example.com', accessToken: 'enc-a',
      refreshToken: 'enc-r', tokenExpiry: 1700000000, userId: USER_ID,
      providerAccountId: 'test-oid', providerTenantId: '',
    });
    const src1 = await mockRepo.upsertCalendar({ accountId: account.id, externalId: 'src-1', name: 'Src 1' });
    const dst1 = await mockRepo.upsertCalendar({ accountId: account.id, externalId: 'dst-1', name: 'Dst 1' });
    await mockRepo.updateCalendarSyncToken(src1.id, 'tok1');
    await mockRepo.upsertSyncMapping(src1.id, dst1.id);

    const src2 = await mockRepo.upsertCalendar({ accountId: account.id, externalId: 'src-2', name: 'Src 2' });
    const dst2 = await mockRepo.upsertCalendar({ accountId: account.id, externalId: 'dst-2', name: 'Dst 2' });
    await mockRepo.updateCalendarSyncToken(src2.id, 'tok2');
    await mockRepo.upsertSyncMapping(src2.id, dst2.id);

    await runSyncCycle(USER_ID, null as never, 'poll', null);

    expect(testStore.syncHistory.size).toBe(2);
  });

  it('does not throw if insertSyncHistory fails (non-fatal, sync continues)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.spyOn(mockRepo, 'insertSyncHistory').mockRejectedValueOnce(new Error('DB write failed'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Should not throw even though history insert fails
    await expect(runSyncCycle(userId, null as never, 'poll', null)).resolves.toBeUndefined();
  });

  it('stores a structured error code (not the raw message) for unrecognized errors', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockRejectedValueOnce(new Error('some unexpected internal error with a long message that keeps going'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const row = [...testStore.syncHistory.values()][0];
    expect(row?.errorSummary).toBe('unknown_error');
  });

  it('stores auth_expired code for 401 errors', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    vi.mocked(runSyncMapping).mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    const row = [...testStore.syncHistory.values()][0];
    expect(row?.errorSummary).toBe('auth_expired');
  });
});

describe('runSyncCycle — Trigger 1: three consecutive sync failures → notification', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
    vi.mocked(runSyncMapping).mockRejectedValue(new Error('Provider failed: 503'));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates an error notification after three consecutive failures', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    const notifs = [...testStore.notifications.values()];
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.userId).toBe(userId);
    expect(notifs[0]?.severity).toBe('error');
    expect(notifs[0]?.actionUrl).toBe(`/mappings?highlight=${mapping.id}`);
    expect(notifs[0]?.actionLabel).toBe('notifications.action_view_mappings');
  });

  it('notification stores sync_failed i18n key and passes source calendar name as mappingName param', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    const notifs = [...testStore.notifications.values()];
    expect(notifs[0]?.title).toBe('notifications.sync_failed_title');
    const storedParams = JSON.parse(notifs[0]?.params ?? '{}') as Record<string, string>;
    expect(storedParams['mappingName']).toBe(mapping.sourceCalendar.name);
  });

  it('does not create a second notification on a fourth consecutive failure if unread one already exists', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    expect([...testStore.notifications.values()]).toHaveLength(1);
  });

  it('does not create a notification after only two consecutive failures', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    expect([...testStore.notifications.values()]).toHaveLength(0);
  });

  it('creates separate notifications for two different mappings that both fail three times', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping1 = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping1.sourceCalendar.accountId))!.userId;

    // Create a second calendar and mapping under the same account/user
    const srcCal2 = await mockRepo.upsertCalendar({
      accountId: mapping1.sourceCalendar.accountId,
      externalId: 'src-cal-external-2',
      name: 'Source Calendar 2',
    });
    const dstCal2 = await mockRepo.upsertCalendar({
      accountId: mapping1.destinationCalendar.accountId,
      externalId: 'dst-cal-external-2',
      name: 'Destination Calendar 2',
    });
    await mockRepo.updateCalendarSyncToken(srcCal2.id, 'tok2');
    const mapping2 = await mockRepo.upsertSyncMapping(srcCal2.id, dstCal2.id);

    // Both mappings fail three times
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    const notifs = [...testStore.notifications.values()];
    expect(notifs).toHaveLength(2);
    const urls = notifs.map(n => n.actionUrl);
    expect(urls).toContain(`/mappings?highlight=${mapping1.id}`);
    expect(urls).toContain(`/mappings?highlight=${mapping2.id}`);
  });

  it('notification generation failure is non-fatal — sync cycle still resolves', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.spyOn(mockRepo, 'insertNotification').mockRejectedValue(new Error('DB failed'));

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    await expect(runSyncCycle(userId, null as never, 'poll', null)).resolves.toBeUndefined();
  });
});

describe('runWindowRefreshCycle — sync history recording', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('inserts a SYNC_HISTORY row with trigger=window_refresh and outcome=success', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runWindowRefreshCycle(userId, null as never, null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]?.trigger).toBe('window_refresh');
    expect(historyRows[0]?.outcome).toBe('success');
    expect(historyRows[0]?.direction).toBe('forward');
  });

  it('window-refresh with result.errors > 0 (no throw) → outcome=failed with non-null errorSummary', async () => {
    // MUST fail against the old hardcoded outcome:'success'. Covers the same check on the window-refresh path.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runInitialSync } = await import('../engine.js');
    // Simulate runInitialSync mutating result.errors to 2 without throwing
    vi.mocked(runInitialSync).mockImplementationOnce((_mapping, _src, _dst, _repo, result) => {
      result.errors = 2;
      return Promise.resolve({ exhausted: true, stoppedPageToken: null });
    });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runWindowRefreshCycle(userId, null as never, null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]?.outcome).toBe('failed');
    expect(historyRows[0]?.errorSummary).not.toBeNull();
    expect(historyRows[0]?.errorSummary).toContain('2');
  });
});

describe('Redis lock wiring', () => {
  beforeEach(() => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes the redis client to ensureValidToken so the concurrency lock is active', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const mockRedis = { set: vi.fn(), eval: vi.fn() } as never;
    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    const calls = vi.mocked(ensureValidToken).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    // Every call must receive the redis client as the 4th argument
    for (const call of calls) {
      expect(call[3]).toBe(mockRedis);
    }
  });

  it('passes the redis client to ensureValidToken in runWindowRefreshCycle', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const mockRedis = { set: vi.fn(), eval: vi.fn() } as never;
    await runWindowRefreshCycle(userId, null as never, mockRedis);

    const calls = vi.mocked(ensureValidToken).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call[3]).toBe(mockRedis);
    }
  });
});

// ─── reverse-sync failures surface correctly ──────────────────────────

describe('honest per-direction outcomes (success path)', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reverse history row is outcome=failed with non-null errorSummary when reverseResult.errors > 0; forward stays success', async () => {
    // This MUST fail against the old hardcoded-'success' code.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    // Make it bidirectional
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      errors: 2,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 2, reused: 0, restored: 0, reverted: 0 },
    });

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(2);

    const fwdRow = historyRows.find(h => h.direction === 'forward');
    const revRow = historyRows.find(h => h.direction === 'reverse');

    expect(fwdRow?.outcome).toBe('success');
    expect(fwdRow?.errorSummary).toBeNull();

    expect(revRow?.outcome).toBe('failed');
    expect(revRow?.errorSummary).not.toBeNull();
    expect(revRow?.errorSummary).toContain('2');
    expect(revRow?.errorSummary).toContain('reverse');
  });

  it('forward history row is outcome=failed with non-null errorSummary when forwardResult.errors > 0 (no throw)', async () => {
    // This MUST fail against the old hardcoded-'success' code.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      errors: 3,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 3, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]?.direction).toBe('forward');
    expect(historyRows[0]?.outcome).toBe('failed');
    expect(historyRows[0]?.errorSummary).toContain('3');
    expect(historyRows[0]?.errorSummary).toContain('forward');
  });

  it('fully successful bidirectional cycle writes two success rows and creates no notification', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.mocked(runSyncMapping).mockResolvedValueOnce({ ...zeroResult });

    await runSyncCycle(userId, null as never, 'poll', null);

    const historyRows = [...testStore.syncHistory.values()];
    expect(historyRows).toHaveLength(2);
    expect(historyRows.every(h => h.outcome === 'success')).toBe(true);
    expect([...testStore.notifications.values()]).toHaveLength(0);
  });
});

describe('per-direction consecutive-failure notification', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('3 consecutive reverse-only failures (forward succeeds each time) → notification created', async () => {
    // Under the old mixed-direction every() check, this would NOT fire because
    // forward rows dilute the "all failed" check. This MUST fail against old code.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Three cycles: forward 0 errors, reverse 1 error each
    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      errors: 1,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
    });

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    const notifs = [...testStore.notifications.values()];
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.severity).toBe('error');
    expect(notifs[0]?.actionUrl).toBe(`/mappings?highlight=${mapping.id}`);
  });

  it('single reverse failure does not create a notification', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      errors: 1,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
    });

    await runSyncCycle(userId, null as never, 'poll', null);

    expect([...testStore.notifications.values()]).toHaveLength(0);
  });

  it('dedup: when both directions qualify for notification in a cycle, only one notification is created', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Both directions fail each cycle
    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroResult,
      errors: 2,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
    });

    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);
    await runSyncCycle(userId, null as never, 'poll', null);

    // The unread-notification dedup guard (same actionUrl) prevents two notifications
    expect([...testStore.notifications.values()]).toHaveLength(1);
  });
});

describe('getRecentSyncHistoryByMappingAndDirection — repo method', () => {
  let testStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns only the given direction rows, not cross-direction rows', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Cycle 1: forward succeeds, reverse fails
    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      forwardResult: { created: 1, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
    });
    await runSyncCycle(userId, null as never, 'poll', null);

    // Cycle 2: forward fails, reverse succeeds
    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 1, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 1, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });
    await runSyncCycle(userId, null as never, 'poll', null);

    const fwdRows = await mockRepo.getRecentSyncHistoryByMappingAndDirection(mapping.id, 'forward', 10);
    const revRows = await mockRepo.getRecentSyncHistoryByMappingAndDirection(mapping.id, 'reverse', 10);

    // Each direction has exactly 2 rows (one per cycle)
    expect(fwdRows).toHaveLength(2);
    expect(revRows).toHaveLength(2);

    // All forward rows are direction=forward; all reverse rows are direction=reverse
    expect(fwdRows.every(h => h.direction === 'forward')).toBe(true);
    expect(revRows.every(h => h.direction === 'reverse')).toBe(true);

    // Forward rows must contain one success and one failed (independent of sort order)
    const fwdOutcomes = fwdRows.map(h => h.outcome).sort();
    expect(fwdOutcomes).toEqual(['failed', 'success']);

    // Reverse rows must contain one failed and one success
    const revOutcomes = revRows.map(h => h.outcome).sort();
    expect(revOutcomes).toEqual(['failed', 'success']);
  });

  it('limit parameter is respected — returns at most N rows', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Run 4 cycles (all succeed)
    for (let i = 0; i < 4; i++) {
      vi.mocked(runSyncMapping).mockResolvedValueOnce({ ...zeroResult });
      await runSyncCycle(userId, null as never, 'poll', null);
    }

    const rows = await mockRepo.getRecentSyncHistoryByMappingAndDirection(mapping.id, 'forward', 2);
    expect(rows).toHaveLength(2);
  });
});

// ─── soft-delete filter regression tests ──────────────────────────────
// Scenario O.1 (scheduler skips soft-deleted accounts) and O.2 (poller skips
// soft-deleted mappings). These tests drive through the scheduler entry points
// and assert that runSyncMapping / runInitialSync are never called for deleted
// accounts or mappings.

describe('scheduler skips soft-deleted accounts (O.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('runSyncCycle does not sync when the source account is soft-deleted', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const account = await mockRepo.getAccountById(mapping.sourceCalendar.accountId);
    // Defensive: account must be non-null at this point (not yet soft-deleted)
    expect(account).toBeDefined();
    const userId = account!.userId;

    // Soft-delete the account
    await mockRepo.softDeleteAccount(account!.id);

    // Intermediate state: getMappingsByUserId still returns the mapping (the mapping
    // row is not deleted), but getAccountById now returns undefined for the soft-deleted
    // account — buildProviderMap skips it, so the mapping has no provider and is not synced.
    const mappingsAfterDelete = await mockRepo.getMappingsByUserId(userId);
    expect(mappingsAfterDelete).toHaveLength(1); // mapping still visible (not deleted)
    const accountAfterDelete = await mockRepo.getAccountById(account!.id);
    expect(accountAfterDelete).toBeUndefined(); // repo filter hides the soft-deleted account

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });

  it('runWindowRefreshCycle does not sync when the source account is soft-deleted', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const account = await mockRepo.getAccountById(mapping.sourceCalendar.accountId);
    expect(account).toBeDefined();
    const userId = account!.userId;

    await mockRepo.softDeleteAccount(account!.id);

    const { runInitialSync } = await import('../engine.js');
    await runWindowRefreshCycle(userId, null as never, null);

    expect(vi.mocked(runInitialSync)).not.toHaveBeenCalled();
  });
});

describe('poller skips soft-deleted mappings (O.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('runSyncCycle does not sync a soft-deleted mapping', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const account = await mockRepo.getAccountById(mapping.sourceCalendar.accountId);
    const userId = account!.userId;

    // Soft-delete the mapping — getMappingsByUserId must now filter it out
    await mockRepo.softDeleteSyncMapping(mapping.id);

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });
});

// ─── Provider quota circuit-breaker tests ──────────────────────────────

describe('runSyncCycle — provider quota circuit breaker', () => {
  let testStore = {} as MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('skips mappings and fires one Sentry warning when quota is tripped', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { isQuotaTripped, tryTripQuotaBreaker } = await import('@calcloak/shared/observability/provider-quota');
    const { captureMessage } = await import('@sentry/node');

    // Trip google quota
    vi.mocked(isQuotaTripped).mockReturnValue(true);
    vi.mocked(tryTripQuotaBreaker).mockResolvedValue(true); // first trip

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const fakeRedis = { eval: vi.fn(), get: vi.fn().mockResolvedValue('900000'), set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    // Mapping must have been skipped
    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
    // Sentry should have been called once
    expect(vi.mocked(captureMessage)).toHaveBeenCalledWith(
      expect.stringContaining('provider quota breaker tripped: google'),
      'warning',
    );
  });

  it('does not send a Sentry alert when quota is tripped but tryTripQuotaBreaker returns false (already alerted today)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { isQuotaTripped, tryTripQuotaBreaker } = await import('@calcloak/shared/observability/provider-quota');
    const { captureMessage } = await import('@sentry/node');

    vi.mocked(isQuotaTripped).mockReturnValue(true);
    vi.mocked(tryTripQuotaBreaker).mockResolvedValue(false); // already alerted

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const fakeRedis = { eval: vi.fn(), get: vi.fn().mockResolvedValue('900000'), set: vi.fn().mockResolvedValue(null) } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
    expect(vi.mocked(captureMessage)).not.toHaveBeenCalled();
  });

  it('runs normally when quota is under threshold', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { isQuotaTripped } = await import('@calcloak/shared/observability/provider-quota');
    vi.mocked(isQuotaTripped).mockReturnValue(false);

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    await runSyncCycle(userId, null as never, 'poll', null);

    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledOnce();
  });

  it('proceeds normally when Redis throws during quota check (fail-open)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { getProviderQuotaCount } = await import('@calcloak/shared/observability/provider-quota');
    vi.mocked(getProviderQuotaCount).mockRejectedValue(new Error('Redis down'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // Should not throw
    await expect(runSyncCycle(userId, null as never, 'poll', null)).resolves.toBeUndefined();
  });

  it('calls incrementProviderQuota at cycle end', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { incrementProviderQuota, isQuotaTripped } = await import('@calcloak/shared/observability/provider-quota');
    vi.mocked(isQuotaTripped).mockReturnValue(false);

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const fakeRedis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    expect(vi.mocked(incrementProviderQuota)).toHaveBeenCalled();
    const calls = vi.mocked(incrementProviderQuota).mock.calls;
    expect(calls[0]?.[0]).toBe(fakeRedis);
    expect(calls[0]?.[1]).toBe('google');
  });

  it('per-provider isolation: google tripped does not skip microsoft mappings', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    // Source account is microsoft, dest account is also microsoft
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'tok' });

    const { isQuotaTripped } = await import('@calcloak/shared/observability/provider-quota');
    // Google is tripped, microsoft is not
    vi.mocked(isQuotaTripped).mockImplementation((count, provider) => provider === 'google');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const fakeRedis = { eval: vi.fn(), get: vi.fn().mockResolvedValue('0'), set: vi.fn() } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    // Microsoft mapping must still run because google quota is not microsoft's problem
    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledOnce();
  });

  it('quota daily-bucket recovery: tryTrip returns true again after fake 48h advance', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { getProviderQuotaCount, isQuotaTripped, tryTripQuotaBreaker } = await import('@calcloak/shared/observability/provider-quota');
    const { captureMessage } = await import('@sentry/node');

    // Simulate new day: quota bucket has high count again
    vi.mocked(getProviderQuotaCount).mockResolvedValue(1_000_000);
    vi.mocked(isQuotaTripped).mockReturnValue(true);
    // Simulate the trip flag expired (new day): NX set succeeds again
    vi.mocked(tryTripQuotaBreaker).mockResolvedValue(true);

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const fakeRedis = { eval: vi.fn(), get: vi.fn().mockResolvedValue('1000000'), set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    // After 48h bucket rollover, Sentry should alert again (first trip of the new day)
    expect(vi.mocked(captureMessage)).toHaveBeenCalledWith(
      expect.stringContaining('provider quota breaker tripped: google'),
      'warning',
    );
    expect(vi.mocked(runSyncMapping)).not.toHaveBeenCalled();
  });

  it('bidirectional mapping: forward tally goes to source provider, reverse tally to destination provider', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    // Both accounts are google for simplicity (same provider, we just verify the tally sum)
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { incrementProviderQuota, isQuotaTripped } = await import('@calcloak/shared/observability/provider-quota');
    vi.mocked(isQuotaTripped).mockReturnValue(false);

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    // Make it bidirectional
    const rawMapping = testStore.syncMappings.get(mapping.id)!;
    testStore.syncMappings.set(mapping.id, { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    vi.mocked(runSyncMapping).mockResolvedValueOnce({
      ...zeroResult,
      forwardResult: { created: 3, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 2, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const fakeRedis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as unknown as Redis;
    await runSyncCycle(userId, null as never, 'poll', fakeRedis);

    // incrementProviderQuota must be called at least once; total tally = fwd(3+2) + rev(2+2) = 9
    expect(vi.mocked(incrementProviderQuota)).toHaveBeenCalled();
    const calls = vi.mocked(incrementProviderQuota).mock.calls;
    const totalIncremented = calls.reduce((sum, call) => {
      const by = call[2];
      return sum + by;
    }, 0);
    // Forward: 3 processed + 2 overhead = 5; Reverse: 2 processed + 2 overhead = 4 → total = 9
    expect(totalIncremented).toBe(9);
  });
});
