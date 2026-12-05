import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Repository mocks
const mockGetAccountById = vi.fn();
const mockUpsertCalendar = vi.fn().mockResolvedValue({ id: 'cal-db-id', externalId: 'cal-ext-1' });
const mockUpdateAccountTokens = vi.fn().mockResolvedValue(undefined);
const mockGetCalendarsByAccountId = vi.fn().mockResolvedValue([]);
const mockIsCalendarReferencedByActiveMapping = vi.fn().mockResolvedValue(false);
const mockDeleteCalendarById = vi.fn().mockResolvedValue(undefined);
const mockGetCalendarByAccountAndExternalId = vi.fn().mockResolvedValue(undefined);
const mockGetActiveMappingsBrokenByCalendarDowngrade = vi.fn().mockResolvedValue([]);
const mockPauseSyncMapping = vi.fn().mockResolvedValue(undefined);
const mockGetUserIdForCalendar = vi.fn().mockResolvedValue(undefined);

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    getAccountById: mockGetAccountById,
    upsertCalendar: mockUpsertCalendar,
    updateAccountTokens: mockUpdateAccountTokens,
    getCalendarsByAccountId: mockGetCalendarsByAccountId,
    isCalendarReferencedByActiveMapping: mockIsCalendarReferencedByActiveMapping,
    deleteCalendarById: mockDeleteCalendarById,
    getCalendarByAccountAndExternalId: mockGetCalendarByAccountAndExternalId,
    getActiveMappingsBrokenByCalendarDowngrade: mockGetActiveMappingsBrokenByCalendarDowngrade,
    pauseSyncMapping: mockPauseSyncMapping,
    getUserIdForCalendar: mockGetUserIdForCalendar,
  })),
}));

const mockNotifyPermissionLost = vi.fn().mockResolvedValue(undefined);

vi.mock('../notifications.js', () => ({
  notifyPermissionLost: (...args: unknown[]): unknown => mockNotifyPermissionLost(...args),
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

const mockListCalendars = vi.fn().mockResolvedValue([]);
const MockGoogleCalendarProvider = vi.fn().mockImplementation(() => ({
  listCalendars: mockListCalendars,
}));
const MockMicrosoftCalendarProvider = vi.fn().mockImplementation(() => ({
  listCalendars: mockListCalendars,
}));

vi.mock('../../providers/google.js', () => ({
  GoogleCalendarProvider: MockGoogleCalendarProvider,
}));

vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: MockMicrosoftCalendarProvider,
}));

const mockEnsureValidToken = vi.fn();
class MockNeedsReauthError extends Error {
  constructor() {
    super('needs reauth');
    this.name = 'NeedsReauthError';
  }
}

vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: (...args: unknown[]): unknown => mockEnsureValidToken(...args),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: MockNeedsReauthError,
}));

vi.mock('../../db/index.js', () => ({
  db: {},
}));

const googleAccount = {
  id: 'account-google-1',
  userId: 'user-1',
  provider: 'google' as const,
  email: 'user@gmail.com',
  accessToken: 'encrypted:access',
  refreshToken: 'encrypted:refresh',
  tokenExpiry: Math.floor(Date.now() / 1000) + 3600,
  status: 'active' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

const microsoftAccount = {
  ...googleAccount,
  id: 'account-ms-1',
  provider: 'microsoft' as const,
  email: 'user@outlook.com',
};

describe('runCalendarRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnsureValidToken.mockResolvedValue({
      provider: 'google',
      client: {},
      accessToken: 'raw-access-token',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('skips gracefully when account is not found', async () => {
    mockGetAccountById.mockResolvedValue(undefined);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh('nonexistent-account', {} as never, null)).resolves.toBeUndefined();

    expect(mockListCalendars).not.toHaveBeenCalled();
    expect(mockUpsertCalendar).not.toHaveBeenCalled();
  });

  it('skips gracefully when account status is needs_reauth', async () => {
    mockGetAccountById.mockResolvedValue({ ...googleAccount, status: 'needs_reauth' });

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).resolves.toBeUndefined();

    expect(mockListCalendars).not.toHaveBeenCalled();
    expect(mockUpsertCalendar).not.toHaveBeenCalled();
  });

  it('propagates NeedsReauthError when ensureValidToken throws it', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockRejectedValue(new MockNeedsReauthError());

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).rejects.toThrow(MockNeedsReauthError);

    expect(mockListCalendars).not.toHaveBeenCalled();
  });

  it('skips gracefully when ensureValidToken throws an unexpected error', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockRejectedValue(new Error('network error'));

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).resolves.toBeUndefined();

    expect(mockListCalendars).not.toHaveBeenCalled();
  });

  it('upserts each calendar returned by listCalendars for a google account', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([
      { externalId: 'cal-ext-1', name: 'Personal' },
      { externalId: 'cal-ext-2', name: 'Work' },
    ]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockUpsertCalendar).toHaveBeenCalledTimes(2);
    expect(mockUpsertCalendar).toHaveBeenCalledWith({
      accountId: googleAccount.id,
      externalId: 'cal-ext-1',
      name: 'Personal',
    });
    expect(mockUpsertCalendar).toHaveBeenCalledWith({
      accountId: googleAccount.id,
      externalId: 'cal-ext-2',
      name: 'Work',
    });
  });

  it('uses MicrosoftCalendarProvider for microsoft accounts', async () => {
    mockGetAccountById.mockResolvedValue(microsoftAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'microsoft', accessToken: 'raw-ms-token' });
    mockListCalendars.mockResolvedValue([{ externalId: 'ms-cal-1', name: 'Inbox Calendar' }]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(microsoftAccount.id, {} as never, null);

    expect(MockMicrosoftCalendarProvider).toHaveBeenCalledWith('raw-ms-token');
    expect(mockUpsertCalendar).toHaveBeenCalledWith({
      accountId: microsoftAccount.id,
      externalId: 'ms-cal-1',
      name: 'Inbox Calendar',
    });
  });

  it('continues to next calendar if upsertCalendar throws for one entry', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([
      { externalId: 'cal-fail', name: 'Failing Calendar' },
      { externalId: 'cal-ok', name: 'Good Calendar' },
    ]);
    mockUpsertCalendar
      .mockRejectedValueOnce(new Error('upsert failed'))
      .mockResolvedValueOnce(undefined);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).resolves.toBeUndefined();

    expect(mockUpsertCalendar).toHaveBeenCalledTimes(2);
  });

  it('propagates NeedsReauthError when listCalendars throws it', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockRejectedValueOnce(new MockNeedsReauthError());

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).rejects.toThrow(MockNeedsReauthError);

    expect(mockUpsertCalendar).not.toHaveBeenCalled();
  });

  it('re-throws unexpected errors from listCalendars', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    const unexpectedError = new Error('provider exploded');
    mockListCalendars.mockRejectedValueOnce(unexpectedError);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await expect(runCalendarRefresh(googleAccount.id, {} as never, null)).rejects.toThrow('provider exploded');

    expect(mockUpsertCalendar).not.toHaveBeenCalled();
  });

  it('does nothing when listCalendars returns an empty array and no DB calendars exist', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([]);
    mockGetCalendarsByAccountId.mockResolvedValue([]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockUpsertCalendar).not.toHaveBeenCalled();
    expect(mockDeleteCalendarById).not.toHaveBeenCalled();
  });

  it('deletes stale calendars not returned by the provider', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([
      { externalId: 'cal-ext-1', name: 'Personal' },
    ]);
    mockGetCalendarsByAccountId.mockResolvedValue([
      { id: 'db-cal-1', accountId: googleAccount.id, externalId: 'cal-ext-1', name: 'Personal', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'db-cal-2', accountId: googleAccount.id, externalId: 'cal-ext-stale', name: 'Stale Calendar', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    mockIsCalendarReferencedByActiveMapping.mockResolvedValue(false);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockIsCalendarReferencedByActiveMapping).toHaveBeenCalledWith('db-cal-2');
    expect(mockDeleteCalendarById).toHaveBeenCalledWith('db-cal-2');
    expect(mockDeleteCalendarById).not.toHaveBeenCalledWith('db-cal-1');
  });

  it('does not delete stale calendars referenced by active mappings', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([
      { externalId: 'cal-ext-1', name: 'Personal' },
    ]);
    mockGetCalendarsByAccountId.mockResolvedValue([
      { id: 'db-cal-1', accountId: googleAccount.id, externalId: 'cal-ext-1', name: 'Personal', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'db-cal-stale-mapped', accountId: googleAccount.id, externalId: 'cal-ext-stale', name: 'Stale but Mapped', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    mockIsCalendarReferencedByActiveMapping.mockResolvedValue(true);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockIsCalendarReferencedByActiveMapping).toHaveBeenCalledWith('db-cal-stale-mapped');
    expect(mockDeleteCalendarById).not.toHaveBeenCalled();
  });

  it('skips deletion for referenced calendars and deletes unreferenced ones', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    // Provider returns one calendar; two others are stale (one mapped, one free)
    mockListCalendars.mockResolvedValue([
      { externalId: 'cal-active', name: 'Active' },
    ]);
    mockGetCalendarsByAccountId.mockResolvedValue([
      { id: 'db-cal-active', accountId: googleAccount.id, externalId: 'cal-active', name: 'Active', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'db-cal-mapped', accountId: googleAccount.id, externalId: 'cal-mapped', name: 'Mapped', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'db-cal-free', accountId: googleAccount.id, externalId: 'cal-free', name: 'Free', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    mockIsCalendarReferencedByActiveMapping
      .mockResolvedValueOnce(true) // db-cal-mapped → keep
      .mockResolvedValueOnce(false); // db-cal-free → delete

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockDeleteCalendarById).toHaveBeenCalledTimes(1);
    expect(mockDeleteCalendarById).toHaveBeenCalledWith('db-cal-free');
    expect(mockDeleteCalendarById).not.toHaveBeenCalledWith('db-cal-mapped');
  });

  it('skips deletion when provider returns 0 calendars but account has calendars in DB', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([]);
    mockGetCalendarsByAccountId.mockResolvedValue([
      { id: 'db-cal-1', accountId: googleAccount.id, externalId: 'cal-ext-1', name: 'Personal', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'db-cal-2', accountId: googleAccount.id, externalId: 'cal-ext-2', name: 'Work', accessRole: null, syncToken: null, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockDeleteCalendarById).not.toHaveBeenCalled();
    expect(mockIsCalendarReferencedByActiveMapping).not.toHaveBeenCalled();
    expect(mockUpsertCalendar).not.toHaveBeenCalled();
  });

  // Permission-downgrade tests (Q6)

  it('pauses destination mapping and notifies when calendar goes true→false (forward mapping)', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: false }]);
    // Old DB row had isWritable=true
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-cal-1', isWritable: true });
    // upsertCalendar returns the new row
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-1', externalId: 'cal-ext-1' });
    // One broken mapping (destination)
    mockGetActiveMappingsBrokenByCalendarDowngrade.mockResolvedValue([{ id: 'mapping-1' }]);
    // pauseSyncMapping returns the paused row (truthy)
    mockPauseSyncMapping.mockResolvedValue({ id: 'mapping-1', pausedReason: 'permission_lost' });
    mockGetUserIdForCalendar.mockResolvedValue('user-1');

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).toHaveBeenCalledWith('db-cal-1');
    expect(mockPauseSyncMapping).toHaveBeenCalledWith('mapping-1', 'permission_lost');
    expect(mockNotifyPermissionLost).toHaveBeenCalledWith({}, 'user-1', 'mapping-1');
  });

  it('pauses source mapping and notifies when calendar goes true→false for a BIDIRECTIONAL mapping', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-src-1', name: 'Personal', isWritable: false }]);
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-src-cal', isWritable: true });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-src-cal', externalId: 'cal-src-1' });
    // Bidirectional mapping broken because source is no longer writable
    mockGetActiveMappingsBrokenByCalendarDowngrade.mockResolvedValue([{ id: 'bidi-mapping-1' }]);
    mockPauseSyncMapping.mockResolvedValue({ id: 'bidi-mapping-1', pausedReason: 'permission_lost' });
    mockGetUserIdForCalendar.mockResolvedValue('user-1');

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockPauseSyncMapping).toHaveBeenCalledWith('bidi-mapping-1', 'permission_lost');
    expect(mockNotifyPermissionLost).toHaveBeenCalledWith({}, 'user-1', 'bidi-mapping-1');
  });

  it('does NOT pause when old is null and new is false (null→false is not a downgrade)', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: false }]);
    // No prior DB row → oldIsWritable = null
    mockGetCalendarByAccountAndExternalId.mockResolvedValue(undefined);
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-new', externalId: 'cal-ext-1' });

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).not.toHaveBeenCalled();
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockNotifyPermissionLost).not.toHaveBeenCalled();
  });

  it('does NOT pause when old is false and new is false (already read-only — edge case: manual resume stays active)', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: false }]);
    // Calendar was already read-only before this refresh (no transition)
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-cal-1', isWritable: false });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-1', externalId: 'cal-ext-1' });

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).not.toHaveBeenCalled();
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockNotifyPermissionLost).not.toHaveBeenCalled();
  });

  it('does NOT pause when old is true and new is true (no change)', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: true }]);
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-cal-1', isWritable: true });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-1', externalId: 'cal-ext-1' });

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).not.toHaveBeenCalled();
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockNotifyPermissionLost).not.toHaveBeenCalled();
  });

  it('does NOT re-pause an already-paused mapping', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: false }]);
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-cal-1', isWritable: true });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-1', externalId: 'cal-ext-1' });
    // getActiveMappingsBrokenByCalendarDowngrade only returns ACTIVE (not paused) mappings
    // Simulated: returns empty because the mapping is already paused
    mockGetActiveMappingsBrokenByCalendarDowngrade.mockResolvedValue([]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).toHaveBeenCalledWith('db-cal-1');
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockNotifyPermissionLost).not.toHaveBeenCalled();
  });

  it('does NOT pause a FORWARD mapping when its source (not destination) loses write access', async () => {
    // Forward mapping only needs writable destination; source read-only is fine.
    // getActiveMappingsBrokenByCalendarDowngrade filters correctly in the repo,
    // so this tests that the repo method is queried and its empty result is respected.
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-src', name: 'Personal', isWritable: false }]);
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-src-cal', isWritable: true });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-src-cal', externalId: 'cal-src' });
    // Repo returns no broken mappings (forward-only mapping with this as source is not broken)
    mockGetActiveMappingsBrokenByCalendarDowngrade.mockResolvedValue([]);

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    expect(mockGetActiveMappingsBrokenByCalendarDowngrade).toHaveBeenCalledWith('db-src-cal');
    expect(mockPauseSyncMapping).not.toHaveBeenCalled();
    expect(mockNotifyPermissionLost).not.toHaveBeenCalled();
  });

  it('pauses and notifies each mapping independently when a calendar with 2 broken mappings is downgraded', async () => {
    mockGetAccountById.mockResolvedValue(googleAccount);
    mockEnsureValidToken.mockResolvedValue({ provider: 'google', client: {}, accessToken: 'raw' });
    mockListCalendars.mockResolvedValue([{ externalId: 'cal-ext-1', name: 'Work', isWritable: false }]);
    mockGetCalendarByAccountAndExternalId.mockResolvedValue({ id: 'db-cal-1', isWritable: true });
    mockUpsertCalendar.mockResolvedValue({ id: 'db-cal-1', externalId: 'cal-ext-1' });
    // Two broken mappings for the same calendar
    mockGetActiveMappingsBrokenByCalendarDowngrade.mockResolvedValue([
      { id: 'mapping-A' },
      { id: 'mapping-B' },
    ]);
    mockPauseSyncMapping
      .mockResolvedValueOnce({ id: 'mapping-A', pausedReason: 'permission_lost' })
      .mockResolvedValueOnce({ id: 'mapping-B', pausedReason: 'permission_lost' });
    mockGetUserIdForCalendar.mockResolvedValue('user-1');

    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    await runCalendarRefresh(googleAccount.id, {} as never, null);

    // getUserIdForCalendar called once (hoisted above the loop)
    expect(mockGetUserIdForCalendar).toHaveBeenCalledTimes(1);
    expect(mockGetUserIdForCalendar).toHaveBeenCalledWith('db-cal-1');

    expect(mockPauseSyncMapping).toHaveBeenCalledTimes(2);
    expect(mockPauseSyncMapping).toHaveBeenCalledWith('mapping-A', 'permission_lost');
    expect(mockPauseSyncMapping).toHaveBeenCalledWith('mapping-B', 'permission_lost');

    expect(mockNotifyPermissionLost).toHaveBeenCalledTimes(2);
    expect(mockNotifyPermissionLost).toHaveBeenCalledWith({}, 'user-1', 'mapping-A');
    expect(mockNotifyPermissionLost).toHaveBeenCalledWith({}, 'user-1', 'mapping-B');
  });
});
