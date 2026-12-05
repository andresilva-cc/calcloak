import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import type { CreateEventParams } from '../../providers/types.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import { runWindowRefreshCycle } from '../scheduler.js';
import { createTestMapping, createTestSetup, makeEvent } from './helpers.js';
import type { MockStore } from './helpers.js';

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

let googleProviderFactory: ReturnType<typeof createMockCalendarProvider>;

vi.mock('../../providers/google.js', () => ({
  GoogleCalendarProvider: vi.fn().mockImplementation(() => googleProviderFactory),
}));

vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => createMockCalendarProvider()),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

// Mock createRepository so runWindowRefreshCycle uses our in-memory mock repo
let mockRepo: ReturnType<typeof createRepository>;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

describe('runWindowRefreshCycle', () => {
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mockStore: MockStore;

  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    mockStore = setup.store;
    mockProvider = createMockCalendarProvider();
    googleProviderFactory = mockProvider;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('happy path: creates a busy block for a recurring event instance not yet in event_links', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Set up a mapping with a non-null syncToken (already past initial sync)
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'existing-sync-token' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // The recurring event instance is NOT in event_links yet
    const recurringInstance = makeEvent({
      id: 'gym-2099-01-15',
      recurringEventId: 'gym-recurring-parent',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [recurringInstance],
      nextSyncToken: 'fresh-window-token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return Promise.resolve(`dst-${String(callCount)}`);
    });

    await runWindowRefreshCycle(userId, null as never, null);

    // A busy block should have been created for the new recurring instance
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);

    // The event link should now exist
    const link = await mockRepo.getEventLinkBySourceIdAndDirection(mapping.id, 'gym-2099-01-15', 'forward');
    expect(link).toBeDefined();

    // The syncToken should have been replaced with the fresh one
    const updatedCal = await mockRepo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('fresh-window-token');
  });

  it('idempotency: calling runWindowRefreshCycle twice creates exactly one busy block per event', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Set up a mapping with a non-null syncToken
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'existing-sync-token' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const recurringInstance = makeEvent({
      id: 'gym-2099-02-01',
      recurringEventId: 'gym-recurring-parent',
    });

    // Both calls return the same event
    mockProvider.listEvents.mockResolvedValue({
      events: [recurringInstance],
      nextSyncToken: 'fresh-window-token',
      nextPageToken: null,
    });

    let createCallCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      createCallCount++;
      return Promise.resolve(`dst-${String(createCallCount)}`);
    });

    // First call — should create the busy block
    await runWindowRefreshCycle(userId, null as never, null);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);

    // Q1: before second call, mock listManagedEvents to return the block created above
    // so drift-detection finds it present+clean and skips (not restores).
    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({
        id: 'dst-1',
        summary: 'Busy',
        transparency: 'opaque',
        isCalcloakManaged: true,
        sourceEventId: recurringInstance.id,
        description: null,
        location: null,
        hasAttendees: false,
        hasConferencing: false,
        colorId: null,
        hasCustomReminders: false,
        msCategories: [],
      }),
    ]);

    // Second call — the event_link already exists; idempotency guard should skip it
    await runWindowRefreshCycle(userId, null as never, null);
    // Still only 1 total createBusyBlock call across both invocations
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  // W3: updateUserLastWindowRefresh write coverage
  it('calls updateUserLastWindowRefresh once with userId and an ISO timestamp after a normal cycle', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'existing-sync-token' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token-after-refresh',
      nextPageToken: null,
    });

    const spy = vi.spyOn(mockRepo, 'updateUserLastWindowRefresh');

    await runWindowRefreshCycle(userId, null as never, null);

    expect(spy).toHaveBeenCalledOnce();
    const [calledUserId, calledTimestamp] = (spy.mock.calls as unknown as [string, string][])[0] ?? [];
    expect(calledUserId).toBe(userId);
    // timestamp must be a parseable ISO string
    expect(Number.isNaN(Date.parse(calledTimestamp ?? ''))).toBe(false);
    // store must reflect the update
    expect(mockStore.userLastWindowRefreshAt.get(userId)).toBe(calledTimestamp);
  });

  it('cycle still resolves when updateUserLastWindowRefresh throws (non-fatal write failure)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'existing-sync-token' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token-after-refresh',
      nextPageToken: null,
    });

    vi.spyOn(mockRepo, 'updateUserLastWindowRefresh').mockRejectedValueOnce(new Error('DB write failed'));

    // Cycle must not propagate the write error
    await expect(runWindowRefreshCycle(userId, null as never, null)).resolves.toBeUndefined();
  });

  it('calls updateUserLastWindowRefresh even when the user has no eligible mappings', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // No mappings set up — getMappingsByUserId returns []
    const userId = 'user-no-mappings';
    const spy = vi.spyOn(mockRepo, 'updateUserLastWindowRefresh');

    await runWindowRefreshCycle(userId, null as never, null);

    expect(spy).toHaveBeenCalledOnce();
    const [calledUserId] = (spy.mock.calls as unknown as [string, string][])[0] ?? [];
    expect(calledUserId).toBe(userId);
  });

  // Regression tests: reverse direction window-refresh for bidirectional mappings

  it('bidirectional: reverse-direction provider.listEvents is called for destinationCalendar and a reverse history row is written', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const rawMapping = await createTestMapping(mockRepo, { sourceSyncToken: 'fwd-sync-token' });
    const mapping = { ...rawMapping, bidirectional: true };
    // Persist the bidirectional flag and a reverse sync token into the mock store so
    // getMappingsByUserId returns it with bidirectional=true
    mockStore.syncMappings.set(mapping.id, {
      ...mockStore.syncMappings.get(mapping.id)!,
      bidirectional: true,
    });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const destCalExternalId = mapping.destinationCalendar.externalId;
    const srcCalExternalId = mapping.sourceCalendar.externalId;

    // forward call (reads srcCal) returns an event; reverse call (reads destCal) returns a different event
    const fwdEvent = makeEvent({ id: 'fwd-event-1', summary: 'Forward event' });
    const revEvent = makeEvent({ id: 'rev-event-1', summary: 'Reverse event' });

    mockProvider.listEvents.mockImplementation(({ calendarId }: { calendarId: string }) => {
      if (calendarId === srcCalExternalId) {
        return Promise.resolve({ events: [fwdEvent], nextSyncToken: 'fwd-fresh-token', nextPageToken: null });
      }
      if (calendarId === destCalExternalId) {
        return Promise.resolve({ events: [revEvent], nextSyncToken: 'rev-fresh-token', nextPageToken: null });
      }
      return Promise.resolve({ events: [], nextSyncToken: null, nextPageToken: null });
    });

    let createCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      createCount++;
      return Promise.resolve(`created-${String(createCount)}`);
    });

    await runWindowRefreshCycle(userId, null as never, null);

    // reverse listEvents must have been called with the destination calendar (read side of reverse)
    const listEventsCalls = mockProvider.listEvents.mock.calls as unknown as [{ calendarId: string }][];
    const calendarIdsRequested = listEventsCalls.map(([args]) => args.calendarId);
    expect(calendarIdsRequested).toContain(destCalExternalId);

    // createBusyBlock must have been called for each direction with the correct WRITE calendar:
    //   forward write → destCalExternalId
    //   reverse write → srcCalExternalId  (the bug: if swapped, both would use destCalExternalId)
    const createCalls = mockProvider.createBusyBlock.mock.calls as unknown as [CreateEventParams][];
    const writeCalendarIds = createCalls.map(([params]) => params.calendarId);
    expect(writeCalendarIds).toContain(destCalExternalId); // forward busy block
    expect(writeCalendarIds).toContain(srcCalExternalId); // reverse busy block

    // a reverse EventLink must exist
    const reverseLink = await mockRepo.getEventLinkBySourceIdAndDirection(mapping.id, 'rev-event-1', 'reverse');
    expect(reverseLink).toBeDefined();

    // the reverse syncToken must have been stored on the mapping
    const updatedMapping = mockStore.syncMappings.get(mapping.id)!;
    expect(updatedMapping.reverseSyncToken).toBe('rev-fresh-token');

    // a 'reverse' sync_history row must exist
    const historyRows = [...mockStore.syncHistory.values()].filter(h => h.syncMappingId === mapping.id);
    const reverseHistoryRow = historyRows.find(h => h.direction === 'reverse');
    expect(reverseHistoryRow).toBeDefined();
    expect(reverseHistoryRow!.trigger).toBe('window_refresh');
  });

  it('reverse idempotency: calling runWindowRefreshCycle twice for a bidirectional mapping creates exactly one reverse busy block', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const rawMapping = await createTestMapping(mockRepo, { sourceSyncToken: 'fwd-sync-token' });
    mockStore.syncMappings.set(rawMapping.id, {
      ...mockStore.syncMappings.get(rawMapping.id)!,
      bidirectional: true,
    });
    const mapping = { ...rawMapping, bidirectional: true };
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const destCalExternalId = mapping.destinationCalendar.externalId;
    const srcCalExternalId = mapping.sourceCalendar.externalId;

    const revEvent = makeEvent({ id: 'rev-idempotent-event', summary: 'Reverse idempotent event' });

    mockProvider.listEvents.mockImplementation(({ calendarId }: { calendarId: string }) => {
      if (calendarId === srcCalExternalId) {
        return Promise.resolve({ events: [], nextSyncToken: 'fwd-token', nextPageToken: null });
      }
      if (calendarId === destCalExternalId) {
        return Promise.resolve({ events: [revEvent], nextSyncToken: 'rev-token', nextPageToken: null });
      }
      return Promise.resolve({ events: [], nextSyncToken: null, nextPageToken: null });
    });

    let createCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      createCount++;
      return Promise.resolve(`rev-busy-${String(createCount)}`);
    });

    // First call — creates the reverse busy block
    await runWindowRefreshCycle(userId, null as never, null);

    const reverseCalls1 = (mockProvider.createBusyBlock.mock.calls as unknown as [CreateEventParams][])
      .filter(([p]) => p.calendarId === srcCalExternalId);
    expect(reverseCalls1).toHaveLength(1);

    // Q1: before second call, mock listManagedEvents to return the reverse busy block so
    // drift-detection finds it present+clean and skips (not restores) the reverse link.
    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({
        id: 'rev-busy-1',
        summary: 'Busy',
        transparency: 'opaque',
        isCalcloakManaged: true,
        sourceEventId: revEvent.id,
        description: null,
        location: null,
        hasAttendees: false,
        hasConferencing: false,
        colorId: null,
        hasCustomReminders: false,
        msCategories: [],
      }),
    ]);

    // Second call — the reverse EventLink already exists; idempotency guard skips re-creation
    await runWindowRefreshCycle(userId, null as never, null);

    const reverseCalls2 = (mockProvider.createBusyBlock.mock.calls as unknown as [CreateEventParams][])
      .filter(([p]) => p.calendarId === srcCalExternalId);
    expect(reverseCalls2).toHaveLength(1); // still only 1 across both runs
  });

  it('non-bidirectional: reverse-direction listEvents is NOT called and no reverse history row is written', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // bidirectional defaults to false in createTestMapping
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'fwd-sync-token' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;
    const destCalExternalId = mapping.destinationCalendar.externalId;

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'fwd-fresh-token',
      nextPageToken: null,
    });

    await runWindowRefreshCycle(userId, null as never, null);

    // listEvents must NOT have been called for the destination calendar
    const listEventsCalls = mockProvider.listEvents.mock.calls as unknown as [{ calendarId: string }][];
    const calendarIdsRequested = listEventsCalls.map(([args]) => args.calendarId);
    expect(calendarIdsRequested).not.toContain(destCalExternalId);

    // no 'reverse' sync_history row
    const historyRows = [...mockStore.syncHistory.values()].filter(h => h.syncMappingId === mapping.id);
    const reverseHistoryRow = historyRows.find(h => h.direction === 'reverse');
    expect(reverseHistoryRow).toBeUndefined();
  });
});
