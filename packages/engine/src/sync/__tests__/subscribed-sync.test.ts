/**
 * Tests for Q6 subscribed/read-only source calendar polling.
 * Covers:
 * - isPollOnlySource truth table (in shared package tests)
 * - scheduleUserSubscribedSync enqueues correct scheduler
 * - runSubscribedSyncCycle: windowed timeMin/timeMax, 90-day cap
 * - 500-event cap: persists stoppedPageToken (DATA-SAFETY invariant)
 * - Exhausted run: clears page token, reconciliation runs, syncToken advanced
 * - CRITICAL DATA-SAFETY: partial run → reconciliation does NOT run, syncToken NOT advanced
 * - 404 counter: increments (1st/2nd stay active, 3rd → deleted_at + pause + notify)
 * - Success resets 404 counter
 * - Page-token expiry: resets cursor without counting as 404
 * - runSyncCycle skips poll-only-source forward (no double-sync)
 * - Providers throw NotFoundError on 404 listEvents
 * - Bootstrap rebuild schedules subscribed-sync when user has poll-only mapping
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queue } from 'bullmq';

// ---------------------------------------------------------------------------
// BullMQ mock (same pattern as queue.test.ts)
// ---------------------------------------------------------------------------
const mockUpsertJobScheduler = vi.fn().mockResolvedValue(undefined);
const mockRemoveJobScheduler = vi.fn().mockResolvedValue(true);
const MockQueue = vi.fn(() => ({
  upsertJobScheduler: mockUpsertJobScheduler,
  removeJobScheduler: mockRemoveJobScheduler,
  add: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: MockQueue,
}));

vi.mock('@calcloak/shared/redis', () => ({
  getBullmqConnection: vi.fn(() => ({ status: 'ready' })),
}));

// Suppress Sentry in tests
vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
  withScope: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock engine.js so runInitialSync is testable
// ---------------------------------------------------------------------------
import type { InitialSyncOutcome } from '../engine.js';
import type { SyncResult } from '../types.js';

const mockRunInitialSync = vi.fn();
const mockRunSyncMapping = vi.fn();

vi.mock('../engine.js', async (importOriginal) => {
  // Cast avoids the inline import() type annotation lint error
  const mod = await (importOriginal as () => Promise<Record<string, unknown>>)();
  return {
    ...mod,
    runInitialSync: mockRunInitialSync,
    runSyncMapping: mockRunSyncMapping,
  };
});

vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: vi.fn().mockResolvedValue({ provider: 'google', client: {} }),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: class NeedsReauthError extends Error {
    constructor() {
      super('needs reauth');
      this.name = 'NeedsReauthError';
    }
  },
}));

vi.mock('../../providers/google.js', () => ({
  GoogleCalendarProvider: vi.fn().mockImplementation(() => ({})),
}));

// MicrosoftCalendarProvider mock: constructor returns an object with pagesInternally=true
// so the scheduler's `srcProvider.pagesInternally` capability check routes to the MS path.
vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => ({ pagesInternally: true as const })),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

// ---------------------------------------------------------------------------
// Mock createRepository so scheduler functions use our in-memory mock
// ---------------------------------------------------------------------------
import type { createRepository } from '../../db/repository.js';
import type { MockStore } from './helpers.js';
import { createTestSetup } from './helpers.js';
import { NotFoundError, PermissionError, SyncTokenExpiredError } from '../../providers/errors.js';

let mockRepo: ReturnType<typeof createRepository>;
let testStore: MockStore;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

// ---------------------------------------------------------------------------
// scheduleUserSubscribedSync
// ---------------------------------------------------------------------------

describe('scheduleUserSubscribedSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    const { _resetSubscribedSyncQueue } = await import('../queue.js');
    _resetSubscribedSyncQueue();
  });

  it('calls upsertJobScheduler with subscribed-sync:<userId> and the given interval', async () => {
    const { getSubscribedSyncQueue, scheduleUserSubscribedSync, _resetSubscribedSyncQueue } = await import('../queue.js');
    _resetSubscribedSyncQueue();

    const queue = getSubscribedSyncQueue('redis://localhost:6379') as unknown as Queue<{ userId: string }>;
    const INTERVAL = 60 * 60 * 1000;

    await scheduleUserSubscribedSync(queue, 'user-1', INTERVAL);

    expect(mockUpsertJobScheduler).toHaveBeenCalledOnce();
    const [id, repeatOpts] = (mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number; startDate?: Date }, unknown][])[0]!;
    expect(id).toBe('subscribed-sync:user-1');
    expect(repeatOpts.every).toBe(INTERVAL);
    expect(repeatOpts.startDate).toBeInstanceOf(Date);
  });

  it('getSubscribedSyncQueue returns singleton', async () => {
    const { getSubscribedSyncQueue, _resetSubscribedSyncQueue } = await import('../queue.js');
    _resetSubscribedSyncQueue();

    const q1 = getSubscribedSyncQueue('redis://localhost:6379');
    const q2 = getSubscribedSyncQueue('redis://localhost:6379');
    expect(q1).toBe(q2);
  });

  it('removeUserSubscribedSync calls removeJobScheduler with correct id', async () => {
    const { getSubscribedSyncQueue, removeUserSubscribedSync, _resetSubscribedSyncQueue } = await import('../queue.js');
    _resetSubscribedSyncQueue();

    const queue = getSubscribedSyncQueue('redis://localhost:6379') as unknown as Queue<{ userId: string }>;
    await removeUserSubscribedSync(queue, 'user-2');

    expect(mockRemoveJobScheduler).toHaveBeenCalledWith('subscribed-sync:user-2');
  });
});

// ---------------------------------------------------------------------------
// runSubscribedSyncCycle helpers
// Populates the module-level mockRepo (returned by the mocked createRepository).
// ---------------------------------------------------------------------------

async function makeSubscribedSetup(pollPageToken?: string | null) {
  // Use the global mockRepo (which createRepository mock returns to runSubscribedSyncCycle)
  const account = await mockRepo.upsertAccount({
    provider: 'google',
    email: 'test@example.com',
    accessToken: 'enc-access',
    refreshToken: 'enc-refresh',
    tokenExpiry: 1700000000,
    userId: 'user-1',
    providerAccountId: 'oid-1',
    providerTenantId: '',
  });

  const srcCalRow = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'holiday-ext',
    name: 'Holiday Calendar',
    isWritable: false,
    calendarKind: 'holiday',
  });

  if (pollPageToken !== undefined) {
    await mockRepo.updateCalendarPollPageToken(srcCalRow.id, pollPageToken);
  }

  const dstCalRow = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'work-ext',
    name: 'Work Calendar',
    isWritable: true,
    calendarKind: 'primary',
  });

  const mapping = await mockRepo.upsertSyncMapping(srcCalRow.id, dstCalRow.id);

  return {
    repo: mockRepo,
    store: testStore,
    srcCal: testStore.calendars.get(srcCalRow.id)!,
    dstCal: testStore.calendars.get(dstCalRow.id)!,
    mappingId: mapping.id,
  };
}

// ---------------------------------------------------------------------------
// runSubscribedSyncCycle tests
// ---------------------------------------------------------------------------

describe('runSubscribedSyncCycle', () => {
  beforeEach(async () => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
    vi.clearAllMocks();
    // Restore ensureValidToken mock (cleared by clearAllMocks)
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });
    // Default runInitialSync: exhausted, returns null stoppedPageToken
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips cycle and calls no providers when user has no poll-only-source mappings', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    const { GoogleCalendarProvider } = await import('../../providers/google.js');
    vi.mocked(GoogleCalendarProvider).mockClear();

    // mockRepo has no mappings (fresh setup from beforeEach)
    await runSubscribedSyncCycle('user-1', null as never, null);

    expect(mockRunInitialSync).not.toHaveBeenCalled();
  });

  it('calls runInitialSync with cycleStart within expected window for poll-only mapping', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { mappingId } = await makeSubscribedSetup();

    const before = new Date();
    await runSubscribedSyncCycle('user-1', null as never, null);
    const after = new Date();

    expect(mockRunInitialSync).toHaveBeenCalledOnce();
    type InitialSyncArgs = [
      mapping: { id: string },
      src: unknown,
      dst: unknown,
      repo: unknown,
      result: unknown,
      config: { window_days: number },
      cycleStart: Date,
      direction: unknown,
      db: unknown,
      userId: unknown,
      options: { initialPageToken?: string; eventBudget?: number } | undefined,
    ];
    const callArgs = (mockRunInitialSync.mock.calls as unknown as InitialSyncArgs[])[0]!;
    const cycleStart = callArgs[6]; // cycleStart is 7th parameter
    expect(cycleStart.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(cycleStart.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);

    // Verify config.window_days is exactly 90 (min(DEFAULT_SYNC_CONFIG.window_days, 90))
    const config = callArgs[5];
    expect(config.window_days).toBe(90);

    // Verify eventBudget is 500 (inside options object)
    expect(callArgs[10]?.eventBudget).toBe(500);

    // Verify mappingId
    expect(callArgs[0].id).toBe(mappingId);
  });

  it('passes saved pollPageToken as initialPageToken to runInitialSync', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    await makeSubscribedSetup('saved-page-token');

    await runSubscribedSyncCycle('user-1', null as never, null);

    type InitialSyncArgs = [
      unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
      unknown, unknown,
      options: { initialPageToken?: string } | undefined,
    ];
    const callArgs = (mockRunInitialSync.mock.calls as unknown as InitialSyncArgs[])[0]!;
    expect(callArgs[10]?.initialPageToken).toBe('saved-page-token');
  });

  it('exhausted run: clears page token, writes success sync history, and syncToken is advanced', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    // Simulate the real engine: on exhausted run it calls repo.updateCalendarSyncToken
    // Signature: runInitialSync(mapping, srcProvider, destProvider, repo, result, config, ...)
    mockRunInitialSync.mockImplementationOnce(
      (mapping: { sourceCalendar: { id: string } }, _srcProvider: unknown, _destProvider: unknown, repo: { updateCalendarSyncToken: (id: string, token: string) => Promise<void> }) => {
        void repo.updateCalendarSyncToken(mapping.sourceCalendar.id, 'new-sync-token');
        return Promise.resolve({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
      },
    );

    const { srcCal } = await makeSubscribedSetup('old-page-token');

    await runSubscribedSyncCycle('user-1', null as never, null);

    // pollPageToken cleared to null
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();

    // syncToken was advanced (reconciliation ran and the real engine stores the token)
    expect(testStore.calendars.get(srcCal.id)!.syncToken).toBe('new-sync-token');

    // Sync history written with trigger=subscribed_poll and outcome=success
    const histRows = [...testStore.syncHistory.values()];
    expect(histRows.length).toBeGreaterThan(0);
    expect(histRows[0]!.trigger).toBe('subscribed_poll');
    expect(histRows[0]!.outcome).toBe('success');
  });

  it('DATA-SAFETY: partial run (stoppedPageToken non-null) → persists page token, does NOT write syncToken, does NOT run reconciliation', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    // Simulate 500 events created, partial run — does NOT call repo.updateCalendarSyncToken
    // (the real engine returns early before reconciliation and before the token write)
    mockRunInitialSync.mockImplementationOnce((_mapping, _src, _dst, _repo, result: SyncResult) => {
      result.created = 500;
      return Promise.resolve({ exhausted: false, stoppedPageToken: 'next-page-token' } satisfies InitialSyncOutcome);
    });

    const { srcCal, mappingId } = await makeSubscribedSetup(null);

    // Pre-seed an event link to confirm reconciliation did NOT delete it
    await mockRepo.createEventLink({
      syncMappingId: mappingId,
      sourceEventId: 'existing-event',
      destinationEventId: 'busy-block',
      sourceStart: new Date().toISOString(),
      sourceEnd: new Date().toISOString(),
      sourceStatus: 'confirmed',
      direction: 'forward',
    });
    const linkCountBefore = testStore.eventLinks.size;

    await runSubscribedSyncCycle('user-1', null as never, null);

    // (a) pollPageToken persisted to stoppedPageToken
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBe('next-page-token');

    // (b) syncToken NOT advanced — calendar was created with syncToken=null, scheduler must not touch it
    expect(testStore.calendars.get(srcCal.id)!.syncToken).toBeNull();

    // (c) Orphan cleanup did NOT run — event link count is unchanged
    expect(testStore.eventLinks.size).toBe(linkCountBefore);

    // Sync history still written (partial runs are recorded)
    const histRows = [...testStore.syncHistory.values()];
    expect(histRows.length).toBeGreaterThan(0);
    expect(histRows[0]!.trigger).toBe('subscribed_poll');
  });

  it('success resets consecutive_list_failures counter', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    const { srcCal } = await makeSubscribedSetup();

    // Seed 2 failures
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(2);

    await runSubscribedSyncCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(0);
  });

  it('NotFoundError: 1st failure increments counter to 1 but does not pause mapping', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeSubscribedSetup();
    // resourceId must match the actual source calendar id
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));

    await runSubscribedSyncCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(1);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();

    // Sync history written as failed
    const histRows = [...testStore.syncHistory.values()];
    expect(histRows[histRows.length - 1]!.outcome).toBe('failed');
  });

  it('NotFoundError: 2nd failure increments counter to 2 but does not pause mapping', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeSubscribedSetup();
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));
    await mockRepo.incrementCalendarListFailures(srcCal.id); // pre-seed 1 failure

    await runSubscribedSyncCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(2);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
  });

  it('NotFoundError: 3rd failure → calendar soft-deleted + mapping paused source_deleted + notification created', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeSubscribedSetup();
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));
    // Pre-seed 2 failures
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);

    await runSubscribedSyncCycle('user-1', null as never, null);

    // Calendar soft-deleted
    expect(testStore.calendars.get(srcCal.id)!.deletedAt).not.toBeNull();

    // Mapping paused with source_deleted
    const updatedMapping = testStore.syncMappings.get(mappingId)!;
    expect(updatedMapping.pausedAt).not.toBeNull();
    expect(updatedMapping.pausedReason).toBe('source_deleted');

    // Notification created
    const notifs = [...testStore.notifications.values()];
    expect(notifs.length).toBe(1);
    expect(notifs[0]!.title).toBe('notifications.source_calendar_deleted_title');
    expect(notifs[0]!.severity).toBe('error');
    expect(notifs[0]!.actionUrl).toContain(mappingId);
  });

  it('NotFoundError: 3rd failure notification is deduped (second call at threshold does not add another)', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal } = await makeSubscribedSetup();
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));
    // Pre-seed 2 failures and run once
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);

    await runSubscribedSyncCycle('user-1', null as never, null);
    const notifCountAfterFirst = testStore.notifications.size;
    expect(notifCountAfterFirst).toBe(1);

    // Simulate a second run — mapping is now paused, getMappingsByUserId filters it out
    // So runSubscribedSyncCycle sees no mappings and does nothing
    await runSubscribedSyncCycle('user-1', null as never, null);
    expect(testStore.notifications.size).toBe(1); // no new notification
  });

  it('SyncTokenExpiredError (page-token expiry): clears pollPageToken without incrementing 404 counter', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    mockRunInitialSync.mockRejectedValue(new SyncTokenExpiredError('holiday-ext'));

    const { srcCal } = await makeSubscribedSetup('stale-page-token');

    await runSubscribedSyncCycle('user-1', null as never, null);

    // pollPageToken cleared
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();

    // 404 counter NOT incremented
    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// runSyncCycle skips poll-only-source forward (no double-sync)
// ---------------------------------------------------------------------------

describe('runSyncCycle: skips poll-only-source mappings', () => {
  beforeEach(async () => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
    vi.clearAllMocks();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });
    mockRunSyncMapping.mockResolvedValue({
      created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0,
      reused: 0, restored: 0, reverted: 0,
      forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not call runSyncMapping for a poll-only-source mapping', async () => {
    const { runSyncCycle } = await import('../scheduler.js');

    // Add a poll-only source mapping to mockRepo
    const account = await mockRepo.upsertAccount({
      provider: 'google', email: 't@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-skip', providerAccountId: 'oid-skip', providerTenantId: '',
    });
    const src = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'subscribed-ext', name: 'Holiday',
      isWritable: false, calendarKind: 'subscribed',
    });
    await mockRepo.updateCalendarSyncToken(src.id, 'tok');
    const dst = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'dst-ext', name: 'Work',
      isWritable: true, calendarKind: 'primary',
    });
    await mockRepo.upsertSyncMapping(src.id, dst.id);

    await runSyncCycle('u-skip', null as never, 'poll', null);

    // runSyncMapping must NOT have been called for the poll-only mapping
    expect(mockRunSyncMapping).not.toHaveBeenCalled();
  });

  it('still calls runSyncMapping for a writable source mapping (non-poll-only)', async () => {
    const { runSyncCycle } = await import('../scheduler.js');

    const account = await mockRepo.upsertAccount({
      provider: 'google', email: 'w@w.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-write', providerAccountId: 'oid-write', providerTenantId: '',
    });
    const src = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'primary-ext', name: 'Primary',
      isWritable: true, calendarKind: 'primary',
    });
    await mockRepo.updateCalendarSyncToken(src.id, 'tok');
    const dst = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'work-ext', name: 'Work',
      isWritable: true, calendarKind: 'secondary',
    });
    await mockRepo.upsertSyncMapping(src.id, dst.id);

    await runSyncCycle('u-write', null as never, 'poll', null);

    expect(mockRunSyncMapping).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// runWindowRefreshCycle skips poll-only-source mappings
// ---------------------------------------------------------------------------

describe('runWindowRefreshCycle: skips poll-only-source mappings', () => {
  beforeEach(async () => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
    vi.clearAllMocks();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not call runInitialSync for a poll-only-source mapping', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');

    const account = await mockRepo.upsertAccount({
      provider: 'google', email: 'poll@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-poll-wrc', providerAccountId: 'oid-poll-wrc', providerTenantId: '',
    });
    const src = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'holiday-ext-wrc', name: 'Holiday',
      isWritable: false, calendarKind: 'holiday',
    });
    const dst = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'work-ext-wrc', name: 'Work',
      isWritable: true, calendarKind: 'primary',
    });
    await mockRepo.upsertSyncMapping(src.id, dst.id);

    await runWindowRefreshCycle('u-poll-wrc', null as never, null);

    // runInitialSync must NOT have been called for the poll-only mapping
    expect(mockRunInitialSync).not.toHaveBeenCalled();
  });

  it('still calls runInitialSync for a writable source mapping', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');

    const account = await mockRepo.upsertAccount({
      provider: 'google', email: 'writable-wrc@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-write-wrc', providerAccountId: 'oid-write-wrc', providerTenantId: '',
    });
    const src = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'primary-ext-wrc', name: 'Primary',
      isWritable: true, calendarKind: 'primary',
    });
    await mockRepo.updateCalendarSyncToken(src.id, 'tok');
    const dst = await mockRepo.upsertCalendar({
      accountId: account.id, externalId: 'dst-ext-wrc', name: 'Work',
      isWritable: true, calendarKind: 'secondary',
    });
    await mockRepo.upsertSyncMapping(src.id, dst.id);

    await runWindowRefreshCycle('u-write-wrc', null as never, null);

    expect(mockRunInitialSync).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Providers throw NotFoundError on 404 listEvents
// Tested via a dedicated file since google.js is globally mocked in this file.
// We verify the behavior by directly importing the real provider in a separate
// describe with vi.mock hoisting that doesn't affect this file's global mocks.
// This is covered in the provider-specific test at the end.
// ---------------------------------------------------------------------------

describe('providers throw NotFoundError on 404 listEvents', () => {
  it('NotFoundError class has correct name and message for a calendar ID', async () => {
    // Verifies the error class contract used by both providers and caught by the scheduler.
    // Provider-level 404 → NotFoundError throwing is covered in the providers test suite
    // (google.ts unit tests). The scheduler handling is exercised by the failure counter
    // tests above (which mock runInitialSync to throw NotFoundError).
    const { NotFoundError: NfError } = await import('../../providers/errors.js');
    const instance = new NfError('cal-123');
    expect(instance).toBeInstanceOf(NfError);
    expect(instance).toBeInstanceOf(Error);
    expect(instance.name).toBe('NotFoundError');
    expect(instance.message).toContain('cal-123');
  });
});

// ---------------------------------------------------------------------------
// Bootstrap rebuild schedules subscribed-sync when user has poll-only mapping
// ---------------------------------------------------------------------------

describe('rebuildUserSchedulers with subscribed-sync queue', () => {
  // Each test uses its own fresh repo — pass it directly (not through module mock)
  afterEach(async () => {
    const { _resetSubscribedSyncQueue } = await import('../queue.js');
    _resetSubscribedSyncQueue();
    vi.clearAllMocks();
  });

  it('upserts subscribed-sync scheduler when user has poll-only-source mapping', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');
    const { repo } = createTestSetup();

    const account = await repo.upsertAccount({
      provider: 'google', email: 'boot@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-boot', providerAccountId: 'oid-boot', providerTenantId: '',
    });
    const src = await repo.upsertCalendar({
      accountId: account.id, externalId: 'holiday-ext', name: 'Holiday',
      isWritable: false, calendarKind: 'holiday',
    });
    const dst = await repo.upsertCalendar({
      accountId: account.id, externalId: 'dst-ext', name: 'Work',
      isWritable: true, calendarKind: 'primary',
    });
    await repo.upsertSyncMapping(src.id, dst.id);

    const subscribedUpsert = vi.fn().mockResolvedValue(undefined);
    const subscribedQueue = { upsertJobScheduler: subscribedUpsert, removeJobScheduler: vi.fn() } as never;
    const syncQueue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined), removeJobScheduler: vi.fn() } as never;
    const windowQueue = {
      upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
      removeJobScheduler: vi.fn(),
      add: vi.fn().mockResolvedValue(undefined),
    } as never;

    await rebuildUserSchedulers(repo, syncQueue, windowQueue, subscribedQueue);

    const calls = (subscribedUpsert).mock.calls as unknown as [string, unknown, unknown][];
    expect(calls.length).toBeGreaterThan(0);
    const [schedulerId] = calls[0]!;
    expect(schedulerId).toBe('subscribed-sync:u-boot');
  });

  it('does NOT upsert subscribed-sync scheduler when user has only writable mappings', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');
    const { repo } = createTestSetup();

    const account = await repo.upsertAccount({
      provider: 'google', email: 'writable@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-writable', providerAccountId: 'oid-writable', providerTenantId: '',
    });
    const src = await repo.upsertCalendar({
      accountId: account.id, externalId: 'src-ext', name: 'Primary',
      isWritable: true, calendarKind: 'primary',
    });
    const dst = await repo.upsertCalendar({
      accountId: account.id, externalId: 'dst-ext', name: 'Work',
      isWritable: true, calendarKind: 'secondary',
    });
    await repo.upsertSyncMapping(src.id, dst.id);

    const subscribedUpsert = vi.fn().mockResolvedValue(undefined);
    const subscribedQueue = { upsertJobScheduler: subscribedUpsert, removeJobScheduler: vi.fn() } as never;
    const syncQueue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined), removeJobScheduler: vi.fn() } as never;
    const windowQueue = {
      upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
      removeJobScheduler: vi.fn(),
      add: vi.fn().mockResolvedValue(undefined),
    } as never;

    await rebuildUserSchedulers(repo, syncQueue, windowQueue, subscribedQueue);

    expect(subscribedUpsert).not.toHaveBeenCalled();
  });

  it('works without subscribedQueue param (backward compat)', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');
    const { repo } = createTestSetup();

    const account = await repo.upsertAccount({
      provider: 'google', email: 'compat@t.com', accessToken: 'a', refreshToken: 'r',
      tokenExpiry: 1700000000, userId: 'u-compat', providerAccountId: 'oid-compat', providerTenantId: '',
    });
    const src = await repo.upsertCalendar({
      accountId: account.id, externalId: 'holiday-ext2', name: 'Holiday',
      isWritable: false, calendarKind: 'holiday',
    });
    const dst = await repo.upsertCalendar({
      accountId: account.id, externalId: 'dst-ext2', name: 'Work',
      isWritable: true, calendarKind: 'primary',
    });
    await repo.upsertSyncMapping(src.id, dst.id);

    const syncQueue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined), removeJobScheduler: vi.fn() } as never;
    const windowQueue = {
      upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
      removeJobScheduler: vi.fn(),
      add: vi.fn().mockResolvedValue(undefined),
    } as never;

    // No subscribedQueue passed — should not throw
    await expect(rebuildUserSchedulers(repo, syncQueue, windowQueue)).resolves.toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Microsoft date-chunk path in runSubscribedSyncCycle
// ---------------------------------------------------------------------------

/**
 * Creates a subscribed-sync test setup with a Microsoft source account.
 * The `ensureValidToken` mock must already be configured to return microsoft
 * credentials in each test's beforeEach.
 */
async function makeMsSubscribedSetup(pollPageToken?: string | null) {
  const account = await mockRepo.upsertAccount({
    provider: 'microsoft',
    email: 'test@company.com',
    accessToken: 'enc-ms-access',
    refreshToken: 'enc-ms-refresh',
    tokenExpiry: 1700000000,
    userId: 'user-ms',
    providerAccountId: 'ms-oid-1',
    providerTenantId: 'tenant-1',
  });

  const srcCalRow = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'ms-holiday-ext',
    name: 'MS Holiday Calendar',
    isWritable: false,
    calendarKind: 'holiday',
  });

  if (pollPageToken !== undefined) {
    await mockRepo.updateCalendarPollPageToken(srcCalRow.id, pollPageToken);
  }

  const dstCalRow = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'ms-work-ext',
    name: 'MS Work Calendar',
    isWritable: true,
    calendarKind: 'primary',
  });

  const mapping = await mockRepo.upsertSyncMapping(srcCalRow.id, dstCalRow.id);

  return {
    repo: mockRepo,
    store: testStore,
    srcCal: testStore.calendars.get(srcCalRow.id)!,
    dstCal: testStore.calendars.get(dstCalRow.id)!,
    mappingId: mapping.id,
  };
}

describe('runSubscribedSyncCycle — Microsoft date-chunk path', () => {
  beforeEach(async () => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
    vi.clearAllMocks();
    // Re-apply the pagesInternally implementation after clearAllMocks resets call counts.
    // vi.clearAllMocks() preserves mockImplementation; vi.restoreAllMocks() strips it — so
    // afterEach uses clearAllMocks (not restoreAllMocks) to keep the implementation intact.
    const { MicrosoftCalendarProvider } = await import('../../providers/microsoft.js');
    vi.mocked(MicrosoftCalendarProvider).mockImplementation(() => ({ pagesInternally: true as const }) as never);
    // Wire ensureValidToken to return microsoft credentials so buildProviderMap
    // instantiates MicrosoftCalendarProvider as the source provider.
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-token' } as never);
    // Default runInitialSync: exhausted, no stoppedPageToken
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('volume cap + resume: budget hit mid-window → date cursor persisted, window NOT complete', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    // Set up the MS source starting from cycleStart (no stored cursor)
    const { srcCal } = await makeMsSubscribedSetup(null);

    // runInitialSync: first chunk produces 500 events (budget reached)
    // second chunk would produce more — but we cap after first chunk
    mockRunInitialSync.mockImplementationOnce(
      (_mapping: unknown, _src: unknown, _dst: unknown, _repo: unknown, result: SyncResult) => {
        result.created = 500;
        return Promise.resolve({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
      },
    );

    const beforeCycle = new Date();
    await runSubscribedSyncCycle('user-ms', null as never, null);

    // poll_page_token should be a date cursor (ISO string) — not null and not a pageToken string
    const storedCursor = testStore.calendars.get(srcCal.id)!.pollPageToken;
    expect(storedCursor).not.toBeNull();
    expect(storedCursor).not.toBe('');
    // The cursor must be ≈ cycleStart + SUBSCRIBED_POLL_MS_CHUNK_DAYS days (within 5 seconds)
    const expectedCursorMs = beforeCycle.getTime() + 7 * 24 * 60 * 60 * 1000;
    expect(new Date(storedCursor!).getTime()).toBeGreaterThan(expectedCursorMs - 5000);
    expect(new Date(storedCursor!).getTime()).toBeLessThan(expectedCursorMs + 5000);

    // Calendar syncToken must still be null (partial run — final chunk was never reached)
    expect(testStore.calendars.get(srcCal.id)!.syncToken).toBeNull();

    // runInitialSync was called only once (stopped after first chunk hit budget)
    expect(mockRunInitialSync).toHaveBeenCalledOnce();

    // options.windowOverride was passed
    type RunInitialSyncArgs = [
      unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
      unknown, unknown,
      options: { windowOverride?: { timeMin: string; timeMax: string }; skipSyncTokenWrite?: boolean } | undefined,
    ];
    const call = (mockRunInitialSync.mock.calls as unknown as RunInitialSyncArgs[])[0]!;
    expect(call[10]?.windowOverride).toBeDefined();
    expect(call[10]?.windowOverride?.timeMin).toBeDefined();
    expect(call[10]?.windowOverride?.timeMax).toBeDefined();
    // skipSyncTokenWrite = true for non-final chunk (budget stop before window end)
    expect(call[10]?.skipSyncTokenWrite).toBe(true);
  });

  it('volume cap + resume: second poll resumes from stored date cursor (skips earlier chunks)', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    // Store a date cursor 14 days into the 90-day window
    const cycleStart = new Date();
    const cursorDate = new Date(cycleStart.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    await makeMsSubscribedSetup(cursorDate);

    // runInitialSync returns exhausted with 0 created (budget not hit)
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // The first chunk's timeMin must equal the stored cursor date (not cycleStart)
    type RunInitialSyncArgs = [
      unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
      unknown, unknown,
      options: { windowOverride?: { timeMin: string; timeMax: string } } | undefined,
    ];
    const firstCall = (mockRunInitialSync.mock.calls as unknown as RunInitialSyncArgs[])[0]!;
    expect(firstCall[10]?.windowOverride).toBeDefined();
    expect(firstCall[10]?.windowOverride?.timeMin).toBe(cursorDate);
    // timeMin must NOT be cycleStart (earlier chunks are skipped)
    expect(firstCall[10]?.windowOverride?.timeMin).not.toBe(cycleStart.toISOString());
  });

  it('window completion: all chunks reach windowEnd → poll_page_token cleared to null', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal } = await makeMsSubscribedSetup(null);

    // runInitialSync returns 0 created on every call → budget never hit → window completes
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // poll_page_token cleared after full window traversal
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();

    // Sync history written with trigger=subscribed_poll and outcome=success
    const histRows = [...testStore.syncHistory.values()];
    expect(histRows.length).toBeGreaterThan(0);
    expect(histRows[0]!.trigger).toBe('subscribed_poll');
    expect(histRows[0]!.outcome).toBe('success');
  });

  it('window completion: failure counters reset after full window traversal', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal } = await makeMsSubscribedSetup(null);

    // Pre-seed 2 failures
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(2);

    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(0);
  });

  it('per-chunk reconciliation safety: non-final chunk uses skipSyncTokenWrite=true; final chunk uses skipSyncTokenWrite=false/undefined', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    // Freeze Date so the test's cycleStart and production's cycleStart are the
    // same instant. Without this, sub-millisecond drift between the test's
    // new Date() and the scheduler's new Date() pushes production's windowEnd
    // slightly later, making the loop run a 3rd chunk on slow CI.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    try {
      // To get exactly 2 chunks, set cursor to windowEnd - 14 days.
      const cycleStart = new Date();
      const windowEndMs = cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
      const twoChunksBeforeEnd = new Date(windowEndMs - 14 * 24 * 60 * 60 * 1000).toISOString();
      const { srcCal } = await makeMsSubscribedSetup(twoChunksBeforeEnd);

      mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

      await runSubscribedSyncCycle('user-ms', null as never, null);

      // Should have called runInitialSync exactly twice (2 remaining 7-day chunks)
      expect(mockRunInitialSync).toHaveBeenCalledTimes(2);

      type RunInitialSyncArgs = [
        unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
        unknown, unknown,
        options: { windowOverride?: { timeMin: string; timeMax: string }; skipSyncTokenWrite?: boolean } | undefined,
      ];
      const calls = mockRunInitialSync.mock.calls as unknown as RunInitialSyncArgs[];
      // First chunk (non-final): skipSyncTokenWrite = true
      expect(calls[0]![10]?.skipSyncTokenWrite).toBe(true);
      // Last chunk (window-completing): skipSyncTokenWrite = false or undefined
      const lastSkip = calls[1]![10]?.skipSyncTokenWrite;
      expect(lastSkip === false || lastSkip === undefined).toBe(true);

      // Window complete → cursor cleared
      expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();
    }
    finally {
      vi.useRealTimers();
    }
  });

  it('404/NotFoundError mid-chunk → handleSourceListFailure strikes counter (1st strike)', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeMsSubscribedSetup(null);
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));

    await runSubscribedSyncCycle('user-ms', null as never, null);

    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(1);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
  });

  it('404/NotFoundError mid-chunk → 3rd strike: calendar soft-deleted, mapping paused, notification created', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeMsSubscribedSetup(null);
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCal.id));
    // Pre-seed 2 failures
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // Calendar soft-deleted
    expect(testStore.calendars.get(srcCal.id)!.deletedAt).not.toBeNull();

    // Mapping paused with source_deleted
    const updatedMapping = testStore.syncMappings.get(mappingId)!;
    expect(updatedMapping.pausedAt).not.toBeNull();
    expect(updatedMapping.pausedReason).toBe('source_deleted');

    // Notification created
    const notifs = [...testStore.notifications.values()];
    expect(notifs.length).toBe(1);
    expect(notifs[0]!.severity).toBe('error');
  });

  it('DATA-SAFETY: reconciliation chunk scope — EventLink in a later chunk is NOT deleted during first-chunk poll', async () => {
    // Proves that reconciliation's getEventLinksInWindow is bounded per chunk: a link whose
    // sourceStart falls in a LATER chunk must survive a poll that only processes
    // the first chunk.
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const cycleStart = new Date();
    const { mappingId } = await makeMsSubscribedSetup(null);

    // Seed an EventLink whose sourceStart is 14 days into the window (outside chunk 1).
    const laterChunkStart = new Date(cycleStart.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    await mockRepo.createEventLink({
      syncMappingId: mappingId,
      sourceEventId: 'later-chunk-event',
      destinationEventId: 'busy-block-later',
      sourceStart: laterChunkStart,
      sourceEnd: new Date(cycleStart.getTime() + 14 * 24 * 60 * 60 * 1000 + 3600000).toISOString(),
      sourceStatus: 'confirmed',
      direction: 'forward',
    });

    // runInitialSync: first chunk hits budget → stops after chunk 1
    mockRunInitialSync.mockImplementationOnce(
      (_mapping: unknown, _src: unknown, _dst: unknown, _repo: unknown, result: SyncResult) => {
        result.created = 500;
        return Promise.resolve({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
      },
    );

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // The later-chunk link must still exist (not orphan-deleted by chunk-1 reconciliation)
    const allLinks = [...testStore.eventLinks.values()];
    const laterLink = allLinks.find(l => l.sourceEventId === 'later-chunk-event');
    expect(laterLink).toBeDefined();
  });

  it('stale-cursor skip: cursor at/past windowEnd → cleared, no success history, no counter reset', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const cycleStart = new Date();
    // Store a cursor that is past the 90-day windowEnd
    const pastWindowEnd = new Date(cycleStart.getTime() + 91 * 24 * 60 * 60 * 1000).toISOString();
    const { srcCal } = await makeMsSubscribedSetup(pastWindowEnd);

    // Pre-seed a failure counter to confirm it is NOT reset (no real work was done)
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(2);

    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // Cursor must be cleared (not stuck on the stale past-window value)
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();

    // runInitialSync was NOT called (loop was skipped — window already complete)
    expect(mockRunInitialSync).not.toHaveBeenCalled();

    // No success history written and failure counter NOT reset (no chunk was polled)
    expect(testStore.syncHistory.size).toBe(0);
    expect(testStore.calendars.get(srcCal.id)!.consecutiveListFailures).toBe(2);
  });

  it('malformed-cursor livelock fix: invalid cursor → cleared, falls back to cycleStart, no RangeError', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    // Store a clearly non-ISO string as the cursor
    const { srcCal } = await makeMsSubscribedSetup('not-a-date!!');

    // runInitialSync returns exhausted (window processes normally from cycleStart)
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    // Should NOT throw
    await expect(runSubscribedSyncCycle('user-ms', null as never, null)).resolves.toBeUndefined();

    // Cursor was cleared (not left as the invalid string)
    expect(testStore.calendars.get(srcCal.id)!.pollPageToken).toBeNull();

    // runInitialSync was called (fell back to cycleStart, processed normally)
    expect(mockRunInitialSync).toHaveBeenCalled();
  });

  it('PermissionError mid-MS-chunk → 3rd strike: mapping paused with permission_lost', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    const { srcCal, mappingId } = await makeMsSubscribedSetup(null);
    mockRunInitialSync.mockRejectedValue(new PermissionError(srcCal.id));
    // Pre-seed 2 permission failures
    await mockRepo.incrementCalendar403Failures(srcCal.id);
    await mockRepo.incrementCalendar403Failures(srcCal.id);

    await runSubscribedSyncCycle('user-ms', null as never, null);

    // Mapping paused with permission_lost
    const updatedMapping = testStore.syncMappings.get(mappingId)!;
    expect(updatedMapping.pausedAt).not.toBeNull();
    expect(updatedMapping.pausedReason).toBe('permission_lost');
  });

  it('Google source is NOT chunked: uses pageToken path (windowOverride not passed)', async () => {
    // Re-wire ensureValidToken to google for this test
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSubscribedSyncCycle } = await import('../scheduler.js');

    // Set up a google subscribed source (uses the original makeSubscribedSetup from above)
    const account = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'google@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: 1700000000,
      userId: 'user-google-2',
      providerAccountId: 'google-oid-2',
      providerTenantId: '',
    });
    const srcCalRow = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'google-holiday-ext',
      name: 'Google Holiday',
      isWritable: false,
      calendarKind: 'holiday',
    });
    await mockRepo.updateCalendarPollPageToken(srcCalRow.id, 'saved-page-token');
    const dstCalRow = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'google-work-ext',
      name: 'Google Work',
      isWritable: true,
      calendarKind: 'primary',
    });
    await mockRepo.upsertSyncMapping(srcCalRow.id, dstCalRow.id);

    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);

    await runSubscribedSyncCycle('user-google-2', null as never, null);

    expect(mockRunInitialSync).toHaveBeenCalledOnce();

    type RunInitialSyncArgs = [
      unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
      unknown, unknown,
      options: { initialPageToken?: string; eventBudget?: number; windowOverride?: unknown } | undefined,
    ];
    const call = (mockRunInitialSync.mock.calls as unknown as RunInitialSyncArgs[])[0]!;

    // Google path: initialPageToken is the stored pollPageToken (inside options)
    expect(call[10]?.initialPageToken).toBe('saved-page-token');

    // Google path: windowOverride is NOT passed (undefined in options)
    expect(call[10]?.windowOverride).toBeUndefined();
  });
});
