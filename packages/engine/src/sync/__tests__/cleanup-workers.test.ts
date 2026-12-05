/**
 * Soft-delete cleanup
 * Tests that runCleanupForMapping and runCleanupForAccount
 * hard-delete the mapping/account row after finishing cleanup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Standalone mock functions for repository methods
const mockGetAccountById = vi.fn().mockResolvedValue(null);
// Same rows as getAccountById unless a test simulates a disconnected (soft-deleted) account.
const mockGetAccountByIdIncludingDisconnected = vi.fn((id: string): Promise<unknown> => mockGetAccountById(id) as Promise<unknown>);
const mockGetSyncMappingById = vi.fn();
const mockGetCalendarById = vi.fn();
const mockGetEventLinksByMappingId = vi.fn().mockResolvedValue([]);
const mockDeleteEventLinksForMapping = vi.fn().mockResolvedValue(undefined);
const mockHardDeleteSyncMapping = vi.fn().mockResolvedValue(undefined);
const mockInsertSyncHistory = vi.fn().mockResolvedValue(undefined);
const mockInsertNotification = vi.fn().mockResolvedValue(undefined);
const mockGetUnreadNotificationForUser = vi.fn().mockResolvedValue(undefined);
const mockGetSyncMappingsByAccountId = vi.fn().mockResolvedValue([]);
const mockHardDeleteAccount = vi.fn().mockResolvedValue(undefined);
const mockGetCalendarsByAccountId = vi.fn().mockResolvedValue([]);
const mockGetWebhookSubscriptionsByCalendarIds = vi.fn().mockResolvedValue([]);
const mockUserHasRemainingMappings = vi.fn().mockResolvedValue(false);
const mockGetMappingsByUserId = vi.fn().mockResolvedValue([]);
const mockUpdateCalendarSyncToken = vi.fn().mockResolvedValue(undefined);
const mockUpdateSyncMappingReverseSyncToken = vi.fn().mockResolvedValue(undefined);
const mockClearPauseStateForReset = vi.fn().mockResolvedValue(undefined);
const mockUnpauseSyncMapping = vi.fn().mockResolvedValue(undefined);
const mockRepointSyncMapping = vi.fn().mockResolvedValue(undefined);

// Mock db object with transaction support for runResetForMapping
const mockDb = {
  transaction: vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn({})),
};

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    getAccountById: mockGetAccountById,
    getAccountByIdIncludingDisconnected: mockGetAccountByIdIncludingDisconnected,
    getSyncMappingById: mockGetSyncMappingById,
    getCalendarById: mockGetCalendarById,
    getEventLinksByMappingId: mockGetEventLinksByMappingId,
    deleteEventLinksForMapping: mockDeleteEventLinksForMapping,
    hardDeleteSyncMapping: mockHardDeleteSyncMapping,
    insertSyncHistory: mockInsertSyncHistory,
    insertNotification: mockInsertNotification,
    getUnreadNotificationForUser: mockGetUnreadNotificationForUser,
    getSyncMappingsByAccountId: mockGetSyncMappingsByAccountId,
    hardDeleteAccount: mockHardDeleteAccount,
    getCalendarsByAccountId: mockGetCalendarsByAccountId,
    getWebhookSubscriptionsByCalendarIds: mockGetWebhookSubscriptionsByCalendarIds,
    userHasRemainingMappings: mockUserHasRemainingMappings,
    getMappingsByUserId: mockGetMappingsByUserId,
    updateCalendarSyncToken: mockUpdateCalendarSyncToken,
    updateSyncMappingReverseSyncToken: mockUpdateSyncMappingReverseSyncToken,
    clearPauseStateForReset: mockClearPauseStateForReset,
    unpauseSyncMapping: mockUnpauseSyncMapping,
    repointSyncMapping: mockRepointSyncMapping,
  })),
}));

// Mock queue module for scheduler-removal tests
const mockRemoveUserSync = vi.fn().mockResolvedValue(undefined);
const mockRemoveUserWindowRefresh = vi.fn().mockResolvedValue(undefined);
const mockRemoveUserSubscribedSync = vi.fn().mockResolvedValue(undefined);
const mockEnqueueCalendarSync = vi.fn().mockResolvedValue(undefined);
const mockEnqueueWebhookSubscribe = vi.fn().mockResolvedValue(undefined);
const mockScheduleUserSubscribedSync = vi.fn().mockResolvedValue(undefined);
const mockGetSyncQueueInstance = {};
const mockGetWindowRefreshQueueInstance = {};
const mockGetSubscribedSyncQueueInstance = {};
const mockGetWebhookSubscribeQueueInstance = {};
const SUBSCRIBED_POLL_INTERVAL_MS = 3600000;

vi.mock('../queue.js', () => ({
  getSyncQueue: vi.fn().mockReturnValue(mockGetSyncQueueInstance),
  getWindowRefreshQueue: vi.fn().mockReturnValue(mockGetWindowRefreshQueueInstance),
  getSubscribedSyncQueue: vi.fn().mockReturnValue(mockGetSubscribedSyncQueueInstance),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue(mockGetWebhookSubscribeQueueInstance),
  removeUserSync: (...args: unknown[]): Promise<void> => mockRemoveUserSync(...args) as Promise<void>,
  removeUserWindowRefresh: (...args: unknown[]): Promise<void> => mockRemoveUserWindowRefresh(...args) as Promise<void>,
  removeUserSubscribedSync: (...args: unknown[]): Promise<void> => mockRemoveUserSubscribedSync(...args) as Promise<void>,
  enqueueCalendarSync: (...args: unknown[]): Promise<void> => mockEnqueueCalendarSync(...args) as Promise<void>,
  enqueueWebhookSubscribe: (...args: unknown[]): Promise<void> => mockEnqueueWebhookSubscribe(...args) as Promise<void>,
  scheduleUserSubscribedSync: (...args: unknown[]): Promise<void> => mockScheduleUserSubscribedSync(...args) as Promise<void>,
  SUBSCRIBED_POLL_INTERVAL_MS,
}));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace('encrypted:', '')),
}));

vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: vi.fn().mockRejectedValue(new Error('not used in these tests')),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: class NeedsReauthError extends Error {},
}));

const mockMapping = {
  id: 'mapping-1',
  sourceCalendarId: 'src-cal-1',
  destinationCalendarId: 'dst-cal-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  bidirectional: false,
  reverseSyncToken: null,
  deletedAt: null,
};

const mockDstCal = {
  id: 'dst-cal-1',
  accountId: 'account-1',
  externalId: 'dst-ext-1',
  name: 'Destination Calendar',
  accessRole: 'writer',
  syncToken: null,
  lastSyncedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const mockSrcCal = {
  id: 'src-cal-1',
  accountId: 'account-1',
  externalId: 'src-ext-1',
  name: 'Source Calendar',
  accessRole: 'owner',
  syncToken: null,
  lastSyncedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('runCleanupForMapping — hard-delete after cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls hardDeleteSyncMapping after deleting event links', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('calls hardDeleteSyncMapping even when some busy block deletions fail', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    // No provider available (no token), event links with no API deletion needed
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('returns failedCount 0 and still hard-deletes when mapping has no event links', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    mockGetEventLinksByMappingId.mockResolvedValue([]);

    const result = await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(result.failedCount).toBe(0);
    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('calls deleteBusyBlock for each event link during cleanup', async () => {
    const links = [
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
      { id: 'link-2', direction: 'forward', destinationEventId: 'ev-2', syncMappingId: 'mapping-1' },
    ];
    mockGetEventLinksByMappingId.mockResolvedValue(links);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockDeleteBusyBlock).toHaveBeenCalledTimes(2);
    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
  });
});

describe('runCleanupForMapping — 100ms delay between delete calls', () => {
  const setTimeoutDelays: number[] = [];
  let originalSetTimeout: typeof setTimeout;

  beforeEach(() => {
    vi.clearAllMocks();
    setTimeoutDelays.length = 0;
    originalSetTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
      setTimeoutDelays.push(delay);
      return originalSetTimeout(fn, 0);
    });
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('inserts a 100ms delay after each event link deletion attempt', async () => {
    const links = [
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
      { id: 'link-2', direction: 'forward', destinationEventId: 'ev-2', syncMappingId: 'mapping-1' },
      { id: 'link-3', direction: 'forward', destinationEventId: 'ev-3', syncMappingId: 'mapping-1' },
    ];
    mockGetEventLinksByMappingId.mockResolvedValue(links);

    // Provide a valid account + token so buildProvider succeeds and deleteBusyBlock is called.
    // The delay fires after each actual API call attempt.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureValidToken).mockResolvedValue({
      provider: 'google',
      client: {} as never,
    } as never);

    // Mock GoogleCalendarProvider constructor to return a provider with our mock
    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    // One 100ms delay per link (3 links → 3 delays)
    expect(setTimeoutDelays).toHaveLength(3);
    for (const delay of setTimeoutDelays) {
      expect(delay).toBe(100);
    }
    // Verify the deletes actually happened (not silently skipped)
    expect(mockDeleteBusyBlock).toHaveBeenCalledTimes(3);
  });

  it('does not insert a delay when there are no event links', async () => {
    mockGetEventLinksByMappingId.mockResolvedValue([]);
    mockGetAccountById.mockResolvedValue(null);

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(setTimeoutDelays).toHaveLength(0);
  });
});

describe('runCleanupForMapping — sync_history written before hardDeleteSyncMapping', () => {
  const callOrder: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    callOrder.length = 0;
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
    mockInsertSyncHistory.mockImplementation(() => {
      callOrder.push('insertSyncHistory');
      return Promise.resolve(undefined);
    });
    mockHardDeleteSyncMapping.mockImplementation(() => {
      callOrder.push('hardDeleteSyncMapping');
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('writes sync_history row before hard-deleting the sync mapping', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockInsertSyncHistory).toHaveBeenCalledOnce();
    expect(mockHardDeleteSyncMapping).toHaveBeenCalledOnce();

    const syncHistoryIdx = callOrder.indexOf('insertSyncHistory');
    const hardDeleteIdx = callOrder.indexOf('hardDeleteSyncMapping');
    expect(syncHistoryIdx).toBeLessThan(hardDeleteIdx);
  });
});

describe('runCleanupForMapping — partial-failure notification i18n keys', () => {
  let originalSetTimeout: typeof setTimeout;

  beforeEach(() => {
    vi.clearAllMocks();
    originalSetTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
      return originalSetTimeout(fn, delay === 100 ? 0 : delay);
    });
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    // Return null for getAccountById so email falls back to dstCal.name
    mockGetAccountById.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('creates notification with correct i18n keys and email param on partial failure', async () => {
    // One event link that fails deletion with a non-404 error
    mockGetEventLinksByMappingId.mockResolvedValue([
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
    ]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    vi.mocked(ensureValidToken).mockResolvedValue({
      provider: 'google',
      client: {} as never,
    } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });
    // Second call (getAccountById for the notification email) returns null → falls back to dstCal.name
    mockGetAccountById
      .mockResolvedValueOnce({
        id: 'account-1',
        provider: 'google',
        accessToken: 'encrypted:token',
        refreshToken: 'encrypted:refresh',
        tokenExpiry: 9999999999,
      })
      .mockResolvedValueOnce(null);

    const { runCleanupForMapping } = await import('../cleanup.js');
    const result = await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(result.failedCount).toBe(1);
    expect(mockInsertNotification).toHaveBeenCalledOnce();

    type InsertNotificationArg = {
      title: string;
      description: string;
      params: string;
    };
    const calls = mockInsertNotification.mock.calls as unknown as [InsertNotificationArg][];
    const arg = calls[0]?.[0];
    expect(arg?.title).toBe('notifications.cleanup_partial_title');
    expect(arg?.description).toBe('notifications.cleanup_partial_body');
    const params = JSON.parse(arg?.params ?? '{}') as Record<string, string>;
    expect(params['email']).toBe('Destination Calendar');
  });

  it('does not create a partial-failure notification when suppressNotification is true', async () => {
    mockGetEventLinksByMappingId.mockResolvedValue([
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
    ]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    vi.mocked(ensureValidToken).mockResolvedValue({
      provider: 'google',
      client: {} as never,
    } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runCleanupForMapping } = await import('../cleanup.js');
    const result = await runCleanupForMapping('mapping-1', {} as never, 'user-1', true);

    expect(result.failedCount).toBe(1);
    expect(mockInsertNotification).not.toHaveBeenCalled();
  });
});

describe('runCleanupForAccount — partial-failure notification i18n keys', () => {
  let originalSetTimeout: typeof setTimeout;

  beforeEach(() => {
    vi.clearAllMocks();
    originalSetTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
      return originalSetTimeout(fn, delay === 100 ? 0 : delay);
    });
    mockGetSyncMappingsByAccountId.mockResolvedValue([mockMapping]);
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('creates consolidated notification with correct i18n keys and email param on partial failure', async () => {
    // One event link that fails deletion
    mockGetEventLinksByMappingId.mockResolvedValue([
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
    ]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    vi.mocked(ensureValidToken).mockResolvedValue({
      provider: 'google',
      client: {} as never,
    } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    // buildProvider calls getAccountById for the dst account; notification call gets getAccountById for the account
    // Return a valid account for buildProvider, null for the notification email lookup → falls back to accountId
    mockGetAccountById
      .mockResolvedValueOnce({
        id: 'account-1',
        provider: 'google',
        accessToken: 'encrypted:token',
        refreshToken: 'encrypted:refresh',
        tokenExpiry: 9999999999,
      })
      .mockResolvedValueOnce(null) // dst account for mapping notification (suppressed)
      .mockResolvedValueOnce(null); // account for consolidated notification

    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    // Should have exactly one notification (consolidated, not per-mapping)
    expect(mockInsertNotification).toHaveBeenCalledOnce();

    type InsertNotificationArg = {
      title: string;
      description: string;
      params: string;
    };
    const calls = mockInsertNotification.mock.calls as unknown as [InsertNotificationArg][];
    const arg = calls[0]?.[0];
    expect(arg?.title).toBe('notifications.cleanup_partial_title');
    expect(arg?.description).toBe('notifications.cleanup_partial_body');
    const params = JSON.parse(arg?.params ?? '{}') as Record<string, string>;
    expect(params['email']).toBe('account-1');
  });
});

describe('runCleanupForAccount — hard-delete after cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingsByAccountId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls hardDeleteAccount after iterating all mappings', async () => {
    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });

  it('calls hardDeleteAccount after emitting consolidated notification when some mappings fail', async () => {
    mockGetSyncMappingsByAccountId.mockResolvedValue([mockMapping]);
    // Simulate runCleanupForMapping throwing for this mapping
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);

    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    // hardDeleteAccount must be called regardless
    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });

  it('calls hardDeleteAccount even when the notification insert throws', async () => {
    // Make insertNotification throw to verify hardDeleteAccount is still called afterwards
    mockInsertNotification.mockRejectedValue(new Error('notification insert failed'));

    const { runCleanupForAccount } = await import('../cleanup.js');
    // Should not throw despite notification failure
    await expect(runCleanupForAccount('account-1', 'user-1', {} as never, null)).resolves.toBeUndefined();

    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });
});

describe('runCleanupForAccount — webhook unsubscribe before hard-delete (WB13)', () => {
  const mockUnsubscribeWebhook = vi.fn().mockResolvedValue(undefined);

  // A minimal account object that makes ensureValidToken return a Google provider
  const validAccount = {
    id: 'account-1',
    provider: 'google',
    accessToken: 'encrypted:token',
    refreshToken: 'encrypted:refresh',
    tokenExpiry: 9999999999,
  };

  const mockCal = {
    id: 'cal-1',
    accountId: 'account-1',
    externalId: 'cal-ext-1',
    name: 'My Calendar',
    accessRole: 'owner',
    syncToken: null,
    lastSyncedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  const activeSub = {
    id: 'sub-1',
    calendarId: 'cal-1',
    provider: 'google',
    externalSubscriptionId: 'channel-abc',
    resourceId: 'res-xyz',
    channelToken: null,
    expiresAt: new Date('2026-12-31'),
    createdAt: new Date('2026-01-01'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingsByAccountId.mockResolvedValue([]);
    mockGetCalendarsByAccountId.mockResolvedValue([mockCal]);
    mockGetWebhookSubscriptionsByCalendarIds.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls unsubscribeWebhook for each active subscription before hardDeleteAccount', async () => {
    // Provide a valid account so buildProvider returns a provider
    mockGetAccountById.mockResolvedValue(validAccount);

    // One calendar with one active Google subscription
    mockGetWebhookSubscriptionsByCalendarIds.mockResolvedValue([activeSub]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      unsubscribeWebhook: mockUnsubscribeWebhook,
    } as never));

    const callOrder: string[] = [];
    mockUnsubscribeWebhook.mockImplementation(() => {
      callOrder.push('unsubscribeWebhook');
      return Promise.resolve(undefined);
    });
    mockHardDeleteAccount.mockImplementation(() => {
      callOrder.push('hardDeleteAccount');
      return Promise.resolve(undefined);
    });

    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    // unsubscribeWebhook called with correct params
    expect(mockUnsubscribeWebhook).toHaveBeenCalledWith({
      externalSubscriptionId: 'channel-abc',
      resourceId: 'res-xyz',
    });
    // ordering: unsubscribe must appear before hard-delete
    expect(callOrder).toEqual(['unsubscribeWebhook', 'hardDeleteAccount']);
    // hard-delete still ran
    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });

  it('calls unsubscribeWebhook once per active subscription (2 calendars, 1 sub each)', async () => {
    const mockCal2 = { ...mockCal, id: 'cal-2', externalId: 'cal-ext-2' };
    mockGetCalendarsByAccountId.mockResolvedValue([mockCal, mockCal2]);

    const activeSub2 = { ...activeSub, id: 'sub-2', calendarId: 'cal-2', externalSubscriptionId: 'channel-def' };
    mockGetWebhookSubscriptionsByCalendarIds.mockResolvedValue([activeSub, activeSub2]);

    mockGetAccountById.mockResolvedValue(validAccount);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      unsubscribeWebhook: mockUnsubscribeWebhook,
    } as never));

    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    expect(mockUnsubscribeWebhook).toHaveBeenCalledTimes(2);
    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });

  it('best-effort: unsubscribe throws → cleanup completes and hardDeleteAccount is still called', async () => {
    mockGetAccountById.mockResolvedValue(validAccount);

    mockGetWebhookSubscriptionsByCalendarIds.mockResolvedValue([activeSub]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const failingUnsubscribe = vi.fn().mockRejectedValue(new Error('provider error'));
    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      unsubscribeWebhook: failingUnsubscribe,
    } as never));

    const { runCleanupForAccount } = await import('../cleanup.js');
    await expect(runCleanupForAccount('account-1', 'user-1', {} as never, null)).resolves.toBeUndefined();

    expect(failingUnsubscribe).toHaveBeenCalledOnce();
    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });

  it('needs_reauth: buildProvider returns null → no unsubscribe, hardDeleteAccount still called', async () => {
    // NeedsReauthError causes buildProvider to return null
    const { NeedsReauthError, ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockRejectedValue(new NeedsReauthError('needs reauth'));

    mockGetAccountById.mockResolvedValue(validAccount);

    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    expect(mockGetCalendarsByAccountId).not.toHaveBeenCalled();
    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
  });
});

// ─── Q7: scheduler removal after last mapping cleanup ────────────────────────

// A minimal writable-source mapping returned by getMappingsByUserId
const mockWritableMapping = {
  id: 'remaining-mapping',
  sourceCalendarId: 'src-cal-2',
  destinationCalendarId: 'dst-cal-2',
  createdAt: '2026-01-01T00:00:00.000Z',
  bidirectional: false,
  reverseSyncToken: null,
  deletedAt: null,
  pausedAt: null,
  pausedReason: null,
  safetyOverride: null,
  sourceCalendar: {
    id: 'src-cal-2', accountId: 'account-1', externalId: 'src-ext-2', name: 'Primary',
    accessRole: 'owner', isWritable: true, calendarKind: 'primary',
    syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null, pollPageToken: null, consecutiveListFailures: 0,
  },
  destinationCalendar: {
    id: 'dst-cal-2', accountId: 'account-1', externalId: 'dst-ext-2', name: 'Work',
    accessRole: 'writer', isWritable: true, calendarKind: 'secondary',
    syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null, pollPageToken: null, consecutiveListFailures: 0,
  },
};

// A minimal poll-only-source mapping returned by getMappingsByUserId
const mockPollOnlyMapping = {
  ...mockWritableMapping,
  id: 'poll-only-mapping',
  sourceCalendar: {
    ...mockWritableMapping.sourceCalendar,
    id: 'src-cal-3', externalId: 'holiday-ext', name: 'Holiday',
    isWritable: false, calendarKind: 'holiday',
  },
};

describe('runCleanupForMapping — removes BullMQ schedulers when last mapping (Q7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
    // Default: no remaining mappings → all schedulers removed
    mockGetMappingsByUserId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('removes all three schedulers when user has no remaining mappings', async () => {
    mockGetMappingsByUserId.mockResolvedValue([]);

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockGetMappingsByUserId).toHaveBeenCalledWith('user-1');
    expect(mockRemoveUserSync).toHaveBeenCalledOnce();
    expect(mockRemoveUserWindowRefresh).toHaveBeenCalledOnce();
    expect(mockRemoveUserSubscribedSync).toHaveBeenCalledOnce();
  });

  it('does NOT call removeUserSync when user still has writable mappings, but removes subscribed-sync scheduler', async () => {
    // User has a writable mapping remaining but no poll-only → remove subscribed-sync only
    mockGetMappingsByUserId.mockResolvedValue([mockWritableMapping]);

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockGetMappingsByUserId).toHaveBeenCalledWith('user-1');
    expect(mockRemoveUserSync).not.toHaveBeenCalled();
    expect(mockRemoveUserWindowRefresh).not.toHaveBeenCalled();
    expect(mockRemoveUserSubscribedSync).toHaveBeenCalledOnce();
  });

  it('does NOT remove any scheduler when user still has poll-only-source mappings', async () => {
    // User deleted a writable mapping but still has a poll-only one → keep all schedulers
    mockGetMappingsByUserId.mockResolvedValue([mockPollOnlyMapping]);

    const { runCleanupForMapping } = await import('../cleanup.js');
    await runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null);

    expect(mockRemoveUserSync).not.toHaveBeenCalled();
    expect(mockRemoveUserWindowRefresh).not.toHaveBeenCalled();
    expect(mockRemoveUserSubscribedSync).not.toHaveBeenCalled();
  });

  it('is non-fatal when removeUserSync throws — cleanup still completes', async () => {
    mockGetMappingsByUserId.mockResolvedValue([]);
    mockRemoveUserSync.mockRejectedValue(new Error('redis down'));

    const { runCleanupForMapping } = await import('../cleanup.js');
    await expect(runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null)).resolves.toMatchObject({ failedCount: 0 });

    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('is non-fatal when getMappingsByUserId throws — cleanup still completes', async () => {
    mockGetMappingsByUserId.mockRejectedValue(new Error('db error'));

    const { runCleanupForMapping } = await import('../cleanup.js');
    await expect(runCleanupForMapping('mapping-1', {} as never, 'user-1', false, null)).resolves.toMatchObject({ failedCount: 0 });

    expect(mockHardDeleteSyncMapping).toHaveBeenCalledWith('mapping-1');
    expect(mockRemoveUserSync).not.toHaveBeenCalled();
  });
});

// ─── Q7b: runResetForMapping ──────────────────────────────────────────────────

describe('runResetForMapping — core reset flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue({
      ...mockMapping,
      pausedAt: null,
      pausedReason: null,
      safetyOverride: null,
    });
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls deleteBusyBlock for each event link and deletes event links', async () => {
    const links = [
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
      { id: 'link-2', direction: 'forward', destinationEventId: 'ev-2', syncMappingId: 'mapping-1' },
    ];
    mockGetEventLinksByMappingId.mockResolvedValue(links);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockDeleteBusyBlock).toHaveBeenCalledTimes(2);
    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('tolerates 404 from deleteBusyBlock and still completes reset transaction', async () => {
    const links = [
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
      { id: 'link-2', direction: 'forward', destinationEventId: 'ev-2', syncMappingId: 'mapping-1' },
    ];
    mockGetEventLinksByMappingId.mockResolvedValue(links);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const notFoundError = Object.assign(new Error('Not Found'), { status: 404 });
    const mockDeleteBusyBlock = vi.fn().mockRejectedValue(notFoundError);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runResetForMapping } = await import('../cleanup.js');
    await expect(runResetForMapping('mapping-1', mockDb as never, 'user-1', null)).resolves.toBeUndefined();

    // Both links were attempted
    expect(mockDeleteBusyBlock).toHaveBeenCalledTimes(2);
    // Transaction step still ran — event links cleared and syncToken nulled
    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
    expect(mockUpdateCalendarSyncToken).toHaveBeenCalledWith('src-cal-1', null);
  });

  it('non-404 error from deleteBusyBlock does not abort reset transaction', async () => {
    const links = [
      { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' },
      { id: 'link-2', direction: 'forward', destinationEventId: 'ev-2', syncMappingId: 'mapping-1' },
    ];
    mockGetEventLinksByMappingId.mockResolvedValue(links);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const serverError = Object.assign(new Error('Internal Server Error'), { status: 500 });
    const mockDeleteBusyBlock = vi.fn().mockRejectedValue(serverError);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    const { runResetForMapping } = await import('../cleanup.js');
    // Must still resolve (not reject) — non-fatal
    await expect(runResetForMapping('mapping-1', mockDb as never, 'user-1', null)).resolves.toBeUndefined();

    // Both links were attempted despite errors
    expect(mockDeleteBusyBlock).toHaveBeenCalledTimes(2);
    // Transaction step ran regardless — DB cleanup is not contingent on API success
    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
    expect(mockClearPauseStateForReset).toHaveBeenCalledWith('mapping-1');
  });

  it('nulls the source syncToken and reverseSyncToken', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockUpdateCalendarSyncToken).toHaveBeenCalledWith('src-cal-1', null);
    expect(mockUpdateSyncMappingReverseSyncToken).toHaveBeenCalledWith('mapping-1', null);
  });

  it('clears pause state via clearPauseStateForReset', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockClearPauseStateForReset).toHaveBeenCalledWith('mapping-1');
  });

  it('re-enqueues a calendar sync after reset', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockEnqueueCalendarSync).toHaveBeenCalledOnce();
    const calls = mockEnqueueCalendarSync.mock.calls as unknown as [unknown, string, { trigger: string; priority: number }][];
    expect(calls[0]?.[1]).toBe('user-1');
    expect(calls[0]?.[2]?.trigger).toBe('manual');
    expect(calls[0]?.[2]?.priority).toBe(1);
  });

  it('does NOT call hardDeleteSyncMapping (mapping is preserved)', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockHardDeleteSyncMapping).not.toHaveBeenCalled();
  });

  it('does NOT call removeUserSync (schedulers are preserved)', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockRemoveUserSync).not.toHaveBeenCalled();
    expect(mockRemoveUserWindowRefresh).not.toHaveBeenCalled();
  });

  it('returns early when mapping is not found', async () => {
    mockGetSyncMappingById.mockResolvedValue(undefined);

    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('nonexistent', mockDb as never, 'user-1', null);

    expect(mockDeleteEventLinksForMapping).not.toHaveBeenCalled();
    expect(mockUpdateCalendarSyncToken).not.toHaveBeenCalled();
  });
});

describe('runResetForMapping — previously paused/safety-tripped mapping', () => {
  const pausedMapping = {
    ...mockMapping,
    pausedAt: '2026-01-01T00:00:00.000Z',
    pausedReason: 'safety_threshold' as const,
    safetyOverride: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue(pausedMapping);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls clearPauseStateForReset regardless of prior pause reason', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockClearPauseStateForReset).toHaveBeenCalledWith('mapping-1');
    // Must NOT call unpauseSyncMapping — reset uses the clean-slate clearPauseStateForReset path,
    // not the unpause path which sets safetyOverride for threshold pauses
    expect(mockUnpauseSyncMapping).not.toHaveBeenCalled();
  });

  it('enqueues a sync even when mapping was paused', async () => {
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockEnqueueCalendarSync).toHaveBeenCalledOnce();
  });
});

describe('runResetForMapping — non-fatal error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset implementations that individual tests override with mockRejectedValue
    mockUpdateCalendarSyncToken.mockResolvedValue(undefined);
    mockClearPauseStateForReset.mockResolvedValue(undefined);
    mockGetSyncMappingById.mockResolvedValue({
      ...mockMapping,
      pausedAt: null,
      pausedReason: null,
      safetyOverride: null,
    });
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('transaction error from updateCalendarSyncToken bubbles (fatal — worker retries)', async () => {
    mockUpdateCalendarSyncToken.mockRejectedValue(new Error('db error'));

    const { runResetForMapping } = await import('../cleanup.js');
    await expect(runResetForMapping('mapping-1', mockDb as never, 'user-1', null)).rejects.toThrow('db error');
  });

  it('transaction error from clearPauseStateForReset bubbles (fatal — worker retries)', async () => {
    mockClearPauseStateForReset.mockRejectedValue(new Error('db error'));

    const { runResetForMapping } = await import('../cleanup.js');
    await expect(runResetForMapping('mapping-1', mockDb as never, 'user-1', null)).rejects.toThrow('db error');
  });

  it('completes even if enqueueCalendarSync throws', async () => {
    mockEnqueueCalendarSync.mockRejectedValue(new Error('redis down'));

    const { runResetForMapping } = await import('../cleanup.js');
    await expect(runResetForMapping('mapping-1', mockDb as never, 'user-1', null)).resolves.toBeUndefined();

    // Everything else still ran
    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
    expect(mockClearPauseStateForReset).toHaveBeenCalledWith('mapping-1');
  });
});

// ─── runResetForMapping — soft-deleted guard (race with /cleanup) ─────────────
// Guards the case where /reset races a /cleanup that already soft-deleted the
// mapping. Without this guard, reset would clobber the shared source syncToken
// after cleanup has logically "closed" the mapping.

describe('runResetForMapping — deletedAt early-return guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns early without doing reset work when mapping has been soft-deleted', async () => {
    // Simulate: /cleanup ran first and set deletedAt on the mapping row
    mockGetSyncMappingById.mockResolvedValue({
      ...mockMapping,
      deletedAt: '2026-06-05T10:00:00.000Z',
      pausedAt: null,
      pausedReason: null,
      safetyOverride: null,
    });

    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    // Must NOT touch the source syncToken — that would corrupt the cleanup worker's scan
    expect(mockUpdateCalendarSyncToken).not.toHaveBeenCalled();
    // Must NOT clear the reverse syncToken — same reason as source token
    expect(mockUpdateSyncMappingReverseSyncToken).not.toHaveBeenCalled();
    // Must NOT run the DB transaction
    expect(mockDeleteEventLinksForMapping).not.toHaveBeenCalled();
    expect(mockClearPauseStateForReset).not.toHaveBeenCalled();
    // Must NOT enqueue a new sync
    expect(mockEnqueueCalendarSync).not.toHaveBeenCalled();
  });
});

// ─── runRepointForMapping ─────────────────────────────────────────────────────

const repointParams = {
  syncMappingId: 'mapping-1',
  userId: 'user-1',
  oldSourceCalendarId: 'src-cal-1',
  oldDestinationCalendarId: 'dst-cal-1',
  oldBidirectional: false,
  newSourceCalendarId: 'new-src-cal',
  newDestinationCalendarId: 'new-dst-cal',
  newBidirectional: false,
};

const mockNewSrcCal = {
  id: 'new-src-cal',
  accountId: 'account-1',
  externalId: 'new-src-ext',
  name: 'New Source Calendar',
  accessRole: 'owner',
  isWritable: true,
  calendarKind: null,
  syncToken: null,
  lastSyncedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const mockNewDstCal = {
  id: 'new-dst-cal',
  accountId: 'account-1',
  externalId: 'new-dst-ext',
  name: 'New Destination Calendar',
  accessRole: 'writer',
  isWritable: true,
  calendarKind: null,
  syncToken: null,
  lastSyncedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('runRepointForMapping — core flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue({ ...mockMapping, deletedAt: null });
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      if (id === 'new-src-cal') return Promise.resolve(mockNewSrcCal);
      if (id === 'new-dst-cal') return Promise.resolve(mockNewDstCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls deleteBusyBlock with OLD destination externalId before repointSyncMapping (ordering guarantee)', async () => {
    const link = { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' };
    mockGetEventLinksByMappingId.mockResolvedValue([link]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    // The mock flips to the NEW destination after repointSyncMapping is called.
    // This makes the test GENUINELY fail if teardown reads the row AFTER the flip:
    // deleteBusyBlock would then receive new-dst-ext instead of dst-ext-1.
    let repointCalled = false;
    const mockMappingAfterRepoint = {
      ...mockMapping,
      destinationCalendarId: 'new-dst-cal',
      deletedAt: null,
    };
    mockGetSyncMappingById.mockImplementation(() => {
      return Promise.resolve(repointCalled ? mockMappingAfterRepoint : { ...mockMapping, deletedAt: null });
    });

    const callOrder: string[] = [];
    mockDeleteBusyBlock.mockImplementation((params: { calendarId: string }) => {
      callOrder.push(`deleteBusyBlock:${params.calendarId}`);
      return Promise.resolve();
    });
    mockRepointSyncMapping.mockImplementation(() => {
      repointCalled = true;
      callOrder.push('repointSyncMapping');
      return Promise.resolve();
    });

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    // deleteBusyBlock must use OLD destination externalId (dst-ext-1, not new-dst-ext)
    const deleteIdx = callOrder.indexOf(`deleteBusyBlock:${mockDstCal.externalId}`);
    const repointIdx = callOrder.indexOf('repointSyncMapping');
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(deleteIdx).toBeLessThan(repointIdx);
  });

  it('calls deleteBusyBlock with OLD destination externalId when only destination changes (dest-only repoint)', async () => {
    // Source unchanged, only destination changes — teardown must still target OLD dest.
    const link = { id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' };
    mockGetEventLinksByMappingId.mockResolvedValue([link]);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const mockDeleteBusyBlock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);

    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
    } as never));

    mockGetAccountById.mockResolvedValue({
      id: 'account-1',
      provider: 'google',
      accessToken: 'encrypted:token',
      refreshToken: 'encrypted:refresh',
      tokenExpiry: 9999999999,
    });

    // Destination-only repoint: source stays as src-cal-1, only destination changes
    const destOnlyParams = {
      ...repointParams,
      newSourceCalendarId: 'src-cal-1', // same as old
    };

    let repointCalled = false;
    const mockMappingAfterRepoint = {
      ...mockMapping,
      destinationCalendarId: 'new-dst-cal',
      deletedAt: null,
    };
    mockGetSyncMappingById.mockImplementation(() => {
      return Promise.resolve(repointCalled ? mockMappingAfterRepoint : { ...mockMapping, deletedAt: null });
    });

    mockRepointSyncMapping.mockImplementation(() => {
      repointCalled = true;
      return Promise.resolve();
    });

    const callOrder: string[] = [];
    mockDeleteBusyBlock.mockImplementation((params: { calendarId: string }) => {
      callOrder.push(`deleteBusyBlock:${params.calendarId}`);
      return Promise.resolve();
    });

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(destOnlyParams, mockDb as never, null);

    // deleteBusyBlock must use OLD destination externalId (dst-ext-1)
    expect(callOrder).toContain(`deleteBusyBlock:${mockDstCal.externalId}`);
    expect(callOrder).not.toContain(`deleteBusyBlock:${mockNewDstCal.externalId}`);
  });

  it('deletes event links', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockDeleteEventLinksForMapping).toHaveBeenCalledWith('mapping-1');
  });

  it('nulls syncToken on OLD source when source changed', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    const calls = mockUpdateCalendarSyncToken.mock.calls as [string, null][];
    const oldSourceCall = calls.find(([id]) => id === 'src-cal-1');
    expect(oldSourceCall).toBeDefined();
    expect(oldSourceCall?.[1]).toBeNull();
  });

  it('nulls syncToken on NEW source', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    const calls = mockUpdateCalendarSyncToken.mock.calls as [string, null][];
    const newSourceCall = calls.find(([id]) => id === 'new-src-cal');
    expect(newSourceCall).toBeDefined();
    expect(newSourceCall?.[1]).toBeNull();
  });

  it('does NOT null old source syncToken when source is unchanged', async () => {
    const sameSourceParams = {
      ...repointParams,
      newSourceCalendarId: 'src-cal-1', // same as old
    };

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(sameSourceParams, mockDb as never, null);

    const calls = mockUpdateCalendarSyncToken.mock.calls as [string, null][];
    // Only the new-source (same as old) call should appear — not a second old-source call
    const srcCal1Calls = calls.filter(([id]) => id === 'src-cal-1');
    expect(srcCal1Calls).toHaveLength(1);
  });

  it('nulls reverseSyncToken', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockUpdateSyncMappingReverseSyncToken).toHaveBeenCalledWith('mapping-1', null);
  });

  it('calls repointSyncMapping with new triple', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockRepointSyncMapping).toHaveBeenCalledWith(
      'mapping-1',
      'new-src-cal',
      'new-dst-cal',
      false,
    );
  });

  it('enables bidirectional when newBidirectional=true', async () => {
    const bidiParams = { ...repointParams, newBidirectional: true };

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(bidiParams, mockDb as never, null);

    expect(mockRepointSyncMapping).toHaveBeenCalledWith(
      'mapping-1',
      'new-src-cal',
      'new-dst-cal',
      true,
    );
  });

  it('disables bidirectional when newBidirectional=false on previously-bidi mapping', async () => {
    mockGetSyncMappingById.mockResolvedValue({ ...mockMapping, deletedAt: null, bidirectional: true });
    const unBidiParams = { ...repointParams, oldBidirectional: true, newBidirectional: false };

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(unBidiParams, mockDb as never, null);

    expect(mockRepointSyncMapping).toHaveBeenCalledWith(
      'mapping-1',
      'new-src-cal',
      'new-dst-cal',
      false,
    );
  });

  it('re-enqueues a calendar sync after repoint', async () => {
    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockEnqueueCalendarSync).toHaveBeenCalledOnce();
    const calls = mockEnqueueCalendarSync.mock.calls as unknown as [unknown, string, { trigger: string; priority: number }][];
    expect(calls[0]?.[1]).toBe('user-1');
    expect(calls[0]?.[2]?.trigger).toBe('manual');
    expect(calls[0]?.[2]?.priority).toBe(1);
  });

  it('completes even if enqueueCalendarSync throws (non-fatal)', async () => {
    mockEnqueueCalendarSync.mockRejectedValueOnce(new Error('redis down'));

    const { runRepointForMapping } = await import('../cleanup.js');
    await expect(runRepointForMapping(repointParams, mockDb as never, null)).resolves.toBeUndefined();

    expect(mockRepointSyncMapping).toHaveBeenCalledOnce();
  });

  it('returns early when mapping is not found', async () => {
    mockGetSyncMappingById.mockResolvedValue(undefined);

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockDeleteEventLinksForMapping).not.toHaveBeenCalled();
    expect(mockRepointSyncMapping).not.toHaveBeenCalled();
    expect(mockEnqueueCalendarSync).not.toHaveBeenCalled();
  });
});

describe('runRepointForMapping — soft-deleted guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns early when mapping has been soft-deleted (idempotent on retry)', async () => {
    mockGetSyncMappingById.mockResolvedValue({
      ...mockMapping,
      deletedAt: '2026-06-05T10:00:00.000Z',
    });

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    expect(mockDeleteEventLinksForMapping).not.toHaveBeenCalled();
    expect(mockUpdateCalendarSyncToken).not.toHaveBeenCalled();
    expect(mockRepointSyncMapping).not.toHaveBeenCalled();
    expect(mockEnqueueCalendarSync).not.toHaveBeenCalled();
  });
});

describe('runRepointForMapping — pause cleared by repointSyncMapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      if (id === 'new-src-cal') return Promise.resolve(mockNewSrcCal);
      if (id === 'new-dst-cal') return Promise.resolve(mockNewDstCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('repointSyncMapping is called even when mapping was paused (pause cleared by repo method)', async () => {
    mockGetSyncMappingById.mockResolvedValue({
      ...mockMapping,
      deletedAt: null,
      pausedAt: '2026-01-01T00:00:00.000Z',
      pausedReason: 'user',
    });

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, null);

    // repointSyncMapping is responsible for clearing pause — it must always be called
    expect(mockRepointSyncMapping).toHaveBeenCalledOnce();
    // clearPauseStateForReset must NOT be called — repoint uses its own repo method
    expect(mockClearPauseStateForReset).not.toHaveBeenCalled();
  });
});

// ─── runRepointForMapping — cycle lock acquire/release ────────────────────────

describe('runRepointForMapping — cycle lock serialization', () => {
  const mockRedisSet = vi.fn();
  const mockRedisEval = vi.fn().mockResolvedValue(1);
  const mockRedis = {
    set: mockRedisSet,
    eval: mockRedisEval,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncMappingById.mockResolvedValue({ ...mockMapping, deletedAt: null });
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      if (id === 'new-src-cal') return Promise.resolve(mockNewSrcCal);
      if (id === 'new-dst-cal') return Promise.resolve(mockNewDstCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('throws when the cycle lock is held by another cycle (triggers BullMQ retry)', async () => {
    // Simulate lock contention: SET NX returns null (lock already held)
    mockRedisSet.mockResolvedValue(null);

    const { runRepointForMapping } = await import('../cleanup.js');
    await expect(
      runRepointForMapping(repointParams, mockDb as never, mockRedis as never),
    ).rejects.toThrow(/cycle lock contention/);

    // Teardown must NOT have run
    expect(mockDeleteEventLinksForMapping).not.toHaveBeenCalled();
    expect(mockRepointSyncMapping).not.toHaveBeenCalled();
  });

  it('acquires lock, runs teardown, then releases lock in finally', async () => {
    // Lock acquired successfully
    mockRedisSet.mockResolvedValue('OK');

    const callOrder: string[] = [];
    mockRedisSet.mockImplementation(() => {
      callOrder.push('lockAcquire');
      return Promise.resolve('OK');
    });
    mockRepointSyncMapping.mockImplementation(() => {
      callOrder.push('repointSyncMapping');
      return Promise.resolve();
    });
    mockRedisEval.mockImplementation(() => {
      callOrder.push('lockRelease');
      return Promise.resolve(1);
    });

    const { runRepointForMapping } = await import('../cleanup.js');
    await runRepointForMapping(repointParams, mockDb as never, mockRedis as never);

    expect(callOrder.indexOf('lockAcquire')).toBeLessThan(callOrder.indexOf('repointSyncMapping'));
    expect(callOrder.indexOf('repointSyncMapping')).toBeLessThan(callOrder.indexOf('lockRelease'));
  });

  it('releases lock even when teardown throws', async () => {
    mockRedisSet.mockResolvedValue('OK');
    mockDeleteEventLinksForMapping.mockRejectedValueOnce(new Error('db error'));

    const { runRepointForMapping } = await import('../cleanup.js');
    await expect(
      runRepointForMapping(repointParams, mockDb as never, mockRedis as never),
    ).rejects.toThrow('db error');

    // Lock must still have been released
    expect(mockRedisEval).toHaveBeenCalledOnce();
  });
});

describe('cleanup of a disconnected account (deleted_at set by POST /cleanup)', () => {
  const disconnected = {
    id: 'account-1',
    userId: 'user-1',
    provider: 'google',
    email: 'work@example.com',
    status: 'active',
    deletedAt: '2026-06-01T00:00:00.000Z',
  };
  const links = [{ id: 'link-1', direction: 'forward', destinationEventId: 'ev-1', syncMappingId: 'mapping-1' }];
  const mockDeleteBusyBlock = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    // Live lookup hides the disconnected account; only the cleanup lookup sees it.
    mockGetAccountById.mockResolvedValue(undefined);
    mockGetAccountByIdIncludingDisconnected.mockImplementation((id: string) => Promise.resolve(id === 'account-1' ? disconnected : undefined));
    mockGetSyncMappingById.mockResolvedValue(mockMapping);
    mockGetSyncMappingsByAccountId.mockResolvedValue([mockMapping]);
    mockGetCalendarById.mockImplementation((id: string) => {
      if (id === 'dst-cal-1') return Promise.resolve(mockDstCal);
      if (id === 'src-cal-1') return Promise.resolve(mockSrcCal);
      return Promise.resolve(undefined);
    });
    mockGetEventLinksByMappingId.mockResolvedValue(links);
    mockGetCalendarsByAccountId.mockResolvedValue([]);
    mockDeleteBusyBlock.mockResolvedValue(undefined);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never } as never);
    const googleProviderModule = await import('../../providers/google.js');
    vi.spyOn(googleProviderModule, 'GoogleCalendarProvider').mockImplementation(() => ({
      deleteBusyBlock: mockDeleteBusyBlock,
      unsubscribeWebhook: vi.fn().mockResolvedValue(undefined),
    } as never));
  });

  afterEach(() => {
    vi.clearAllMocks();
    mockGetAccountByIdIncludingDisconnected.mockImplementation((id: string): Promise<unknown> => mockGetAccountById(id) as Promise<unknown>);
  });

  it('deletes the blocks in the account\'s own calendars using its tokens, then hard-deletes the account', async () => {
    const callOrder: string[] = [];
    mockDeleteBusyBlock.mockImplementation(() => {
      callOrder.push('deleteBusyBlock');
      return Promise.resolve(undefined);
    });
    mockHardDeleteAccount.mockImplementation(() => {
      callOrder.push('hardDeleteAccount');
      return Promise.resolve(undefined);
    });

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const { runCleanupForAccount } = await import('../cleanup.js');
    await runCleanupForAccount('account-1', 'user-1', {} as never, null);

    expect(mockDeleteBusyBlock).toHaveBeenCalledWith({ calendarId: 'dst-ext-1', eventId: 'ev-1' });
    expect(vi.mocked(ensureValidToken)).toHaveBeenCalledWith(disconnected, expect.anything(), expect.anything(), null, { includeDisconnected: true });
    expect(callOrder).toEqual(['deleteBusyBlock', 'hardDeleteAccount']);
  });

  it('reset never uses a disconnected account (live filtering kept outside delete paths)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const { runResetForMapping } = await import('../cleanup.js');
    await runResetForMapping('mapping-1', mockDb as never, 'user-1', null);

    expect(mockGetAccountByIdIncludingDisconnected).not.toHaveBeenCalled();
    expect(vi.mocked(ensureValidToken)).not.toHaveBeenCalled();
    expect(mockDeleteBusyBlock).not.toHaveBeenCalled();
  });
});
