/**
 * Tests for source-calendar provider error resilience.
 *
 * Covers:
 * O.4 — source 403 strike counter → pause(permission_lost), no soft-delete
 * O.5 — source 404/403 generalized to runSyncCycle (incremental) and runWindowRefreshCycle
 * M.14 — initial-sync source 404/403 transitions mapping to paused state
 *
 * All three sync paths under test:
 *  - runSyncCycle (incremental path — O.5)
 *  - runWindowRefreshCycle (window-refresh path — O.5)
 *  - runSubscribedSyncCycle (subscribed-poll path — existing behaviour preserved after refactor)
 *
 * Verifies:
 *  - NotFoundError increments consecutiveListFailures; at threshold → soft-delete + pause('source_deleted') + notify
 *  - PermissionError increments consecutive403Failures; at threshold → pause('permission_lost'), NO soft-delete
 *  - Success resets both counters
 *  - Destination-event 404 (recreate path) is NOT mistaken for a source failure
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// BullMQ stub (required for queue.ts import chain)
// ---------------------------------------------------------------------------
vi.mock('bullmq', () => ({
  Queue: vi.fn(() => ({
    upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
    removeJobScheduler: vi.fn().mockResolvedValue(true),
    add: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
  })),
}));

vi.mock('@calcloak/shared/redis', () => ({
  getBullmqConnection: vi.fn(() => ({ status: 'ready' })),
}));

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
  withScope: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock engine.js: runSyncMapping + runInitialSync are controlled per test
// ---------------------------------------------------------------------------
import type { InitialSyncOutcome, SyncMappingResult } from '../engine.js';

const mockRunInitialSync = vi.fn();
const mockRunSyncMapping = vi.fn();

vi.mock('../engine.js', async (importOriginal) => {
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

vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

// ---------------------------------------------------------------------------
// In-memory repository
// ---------------------------------------------------------------------------
import type { createRepository } from '../../db/repository.js';
import type { MockStore } from './helpers.js';
import { createTestSetup } from './helpers.js';
import { NotFoundError, PermissionError } from '../../providers/errors.js';

let mockRepo: ReturnType<typeof createRepository>;
let testStore: MockStore;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const zeroMappingResult: SyncMappingResult = {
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

async function makeStandardMapping() {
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

  const srcCal = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'src-ext',
    name: 'Source Calendar',
    // isWritable must be null/true (not false) — false makes isPollOnlySource return true,
    // causing runSyncCycle to skip this mapping (it routes poll-only sources to subscribed-sync).
    isWritable: null,
    calendarKind: 'secondary',
  });
  // Give it a syncToken so runSyncMapping takes the incremental path
  await mockRepo.updateCalendarSyncToken(srcCal.id, 'tok');

  const dstCal = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'dst-ext',
    name: 'Destination Calendar',
    isWritable: true,
    calendarKind: 'primary',
  });

  const mapping = await mockRepo.upsertSyncMapping(srcCal.id, dstCal.id);

  return {
    srcCalId: srcCal.id,
    dstCalId: dstCal.id,
    mappingId: mapping.id,
    userId: 'user-1',
  };
}

async function makeNonSubscribedMapping() {
  // Non-subscribed = calendarKind that isPollOnlySource returns false for
  return makeStandardMapping();
}

// ---------------------------------------------------------------------------
// O.5 — runSyncCycle (incremental path): 404 strike counter
// ---------------------------------------------------------------------------

describe('runSyncCycle — source NotFoundError (O.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('1st NotFoundError increments consecutiveListFailures to 1, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    // resourceId must match the actual source calendar id so handleSourceListFailure attributes it correctly
    mockRunSyncMapping.mockRejectedValue(new NotFoundError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(1);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();

    const histRows = [...testStore.syncHistory.values()];
    expect(histRows[histRows.length - 1]!.outcome).toBe('failed');
    expect(histRows[histRows.length - 1]!.trigger).toBe('poll');
  });

  it('2nd NotFoundError increments counter to 2, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunSyncMapping.mockRejectedValue(new NotFoundError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId); // pre-seed 1 failure

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(2);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
  });

  it('3rd NotFoundError → calendar soft-deleted + mapping paused(source_deleted) + notification', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunSyncMapping.mockRejectedValue(new NotFoundError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId);
    await mockRepo.incrementCalendarListFailures(srcCalId);

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.deletedAt).not.toBeNull();
    const updatedMapping = testStore.syncMappings.get(mappingId)!;
    expect(updatedMapping.pausedAt).not.toBeNull();
    expect(updatedMapping.pausedReason).toBe('source_deleted');

    const notifs = [...testStore.notifications.values()];
    expect(notifs.length).toBe(1);
    expect(notifs[0]!.title).toBe('notifications.source_calendar_deleted_title');
    expect(notifs[0]!.severity).toBe('error');
  });

  it('success resets both consecutiveListFailures and consecutive403Failures', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    mockRunSyncMapping.mockResolvedValue(zeroMappingResult);
    const { srcCalId } = await makeNonSubscribedMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId);
    await mockRepo.incrementCalendar403Failures(srcCalId);
    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(1);
    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(1);

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(0);
    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// O.4 — runSyncCycle: 403 strike counter → pause(permission_lost), NO soft-delete
// ---------------------------------------------------------------------------

describe('runSyncCycle — source PermissionError (O.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('1st PermissionError increments consecutive403Failures to 1, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunSyncMapping.mockRejectedValue(new PermissionError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(1);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
  });

  it('2nd PermissionError increments counter to 2, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunSyncMapping.mockRejectedValue(new PermissionError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendar403Failures(srcCalId); // pre-seed 1 failure

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(2);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
  });

  it('3rd PermissionError → mapping paused(permission_lost) + NO soft-delete', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunSyncMapping.mockRejectedValue(new PermissionError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendar403Failures(srcCalId);
    await mockRepo.incrementCalendar403Failures(srcCalId);

    await runSyncCycle('user-1', null as never, 'poll', null);

    // Calendar NOT soft-deleted (permission loss is recoverable)
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();

    const updatedMapping = testStore.syncMappings.get(mappingId)!;
    expect(updatedMapping.pausedAt).not.toBeNull();
    expect(updatedMapping.pausedReason).toBe('permission_lost');

    const notifs = [...testStore.notifications.values()];
    expect(notifs.length).toBe(1);
    expect(notifs[0]!.title).toBe('notifications.source_permission_lost_title');
  });
});

// ---------------------------------------------------------------------------
// O.5 — runWindowRefreshCycle: 404 + 403 strike counters
// ---------------------------------------------------------------------------

describe('runWindowRefreshCycle — source 404 / 403 (O.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('NotFoundError at threshold → soft-delete + pause(source_deleted)', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId);
    await mockRepo.incrementCalendarListFailures(srcCalId);

    await runWindowRefreshCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCalId)!.deletedAt).not.toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('source_deleted');

    const hist = [...testStore.syncHistory.values()];
    expect(hist[hist.length - 1]!.trigger).toBe('window_refresh');
    expect(hist[hist.length - 1]!.outcome).toBe('failed');
  });

  it('PermissionError at threshold → pause(permission_lost), no soft-delete', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeNonSubscribedMapping();
    mockRunInitialSync.mockRejectedValue(new PermissionError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendar403Failures(srcCalId);
    await mockRepo.incrementCalendar403Failures(srcCalId);

    await runWindowRefreshCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('permission_lost');
  });

  it('success resets both failure counters', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    mockRunInitialSync.mockResolvedValue({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome);
    const { srcCalId } = await makeNonSubscribedMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId);
    await mockRepo.incrementCalendar403Failures(srcCalId);

    await runWindowRefreshCycle('user-1', null as never, null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(0);
    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(0);
  });

  it('bidirectional reverse-direction NotFoundError strikes destinationCalendar, not sourceCalendar', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');

    const { srcCalId, dstCalId, mappingId } = await makeNonSubscribedMapping();
    // Make mapping bidirectional by mutating the store
    const mapping = testStore.syncMappings.get(mappingId)!;
    testStore.syncMappings.set(mappingId, { ...mapping, bidirectional: true });

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Pre-seed 2 failures on destinationCalendar (the reverse source) so next cycle trips threshold
    await mockRepo.incrementCalendarListFailures(dstCalId);
    await mockRepo.incrementCalendarListFailures(dstCalId);

    // Forward direction succeeds; reverse direction (source = destinationCalendar) throws NotFoundError
    mockRunInitialSync
      .mockResolvedValueOnce({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome) // forward
      .mockRejectedValueOnce(new NotFoundError(dstCalId)); // reverse

    await runWindowRefreshCycle('user-1', null as never, null);

    // destinationCalendar (reverse source) is soft-deleted + mapping paused
    expect(testStore.calendars.get(dstCalId)!.deletedAt).not.toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('source_deleted');

    // sourceCalendar is untouched
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(0);
  });

  it('bidirectional reverse-direction PermissionError strikes destinationCalendar with permission_lost, no soft-delete', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');

    const { srcCalId, dstCalId, mappingId } = await makeNonSubscribedMapping();
    const mapping = testStore.syncMappings.get(mappingId)!;
    testStore.syncMappings.set(mappingId, { ...mapping, bidirectional: true });

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendar403Failures(dstCalId);
    await mockRepo.incrementCalendar403Failures(dstCalId);

    mockRunInitialSync
      .mockResolvedValueOnce({ exhausted: true, stoppedPageToken: null } satisfies InitialSyncOutcome)
      .mockRejectedValueOnce(new PermissionError(dstCalId));

    await runWindowRefreshCycle('user-1', null as never, null);

    // destinationCalendar paused permission_lost, NOT soft-deleted
    expect(testStore.calendars.get(dstCalId)!.deletedAt).toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('permission_lost');

    // sourceCalendar untouched
    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// M.14 — initial-sync path: source 404/403 via runSyncCycle (syncToken=null)
// ---------------------------------------------------------------------------

describe('M.14 — initial-sync source 404/403 (runSyncCycle with no syncToken)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('source 404 on never-synced mapping → pause(source_deleted) after threshold', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const account = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'fresh@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: 1700000000,
      userId: 'user-2',
      providerAccountId: 'oid-2',
      providerTenantId: '',
    });

    const srcCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'fresh-src',
      name: 'Fresh Source',
      isWritable: null,
      calendarKind: 'secondary',
    });
    // syncToken === null → never synced → initial-sync path

    const dstCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'fresh-dst',
      name: 'Fresh Dest',
      isWritable: true,
      calendarKind: 'primary',
    });

    const mapping = await mockRepo.upsertSyncMapping(srcCal.id, dstCal.id);

    // runSyncMapping calls runInitialSync internally when syncToken===null.
    // Mock after creating the calendar so we can use the actual srcCal.id as resourceId.
    mockRunSyncMapping.mockRejectedValue(new NotFoundError(srcCal.id));

    // Pre-seed 2 failures so the next cycle trips the threshold
    await mockRepo.incrementCalendarListFailures(srcCal.id);
    await mockRepo.incrementCalendarListFailures(srcCal.id);

    await runSyncCycle('user-2', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCal.id)!.deletedAt).not.toBeNull();
    const m = testStore.syncMappings.get(mapping.id)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('source_deleted');

    // Notification created
    const notifs = [...testStore.notifications.values()];
    expect(notifs.length).toBeGreaterThan(0);
    expect(notifs[0]!.title).toBe('notifications.source_calendar_deleted_title');
  });

  it('source 403 on never-synced mapping → pause(permission_lost) after threshold, no soft-delete', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const account = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'fresh2@example.com',
      accessToken: 'enc-access2',
      refreshToken: 'enc-refresh2',
      tokenExpiry: 1700000000,
      userId: 'user-3',
      providerAccountId: 'oid-3',
      providerTenantId: '',
    });

    const srcCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'fresh-src2',
      name: 'Fresh Source 2',
      isWritable: null,
      calendarKind: 'secondary',
    });

    const dstCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'fresh-dst2',
      name: 'Fresh Dest 2',
      isWritable: true,
      calendarKind: 'primary',
    });

    const mapping = await mockRepo.upsertSyncMapping(srcCal.id, dstCal.id);

    mockRunSyncMapping.mockRejectedValue(new PermissionError(srcCal.id));

    await mockRepo.incrementCalendar403Failures(srcCal.id);
    await mockRepo.incrementCalendar403Failures(srcCal.id);

    await runSyncCycle('user-3', null as never, 'poll', null);

    // No soft-delete for 403
    expect(testStore.calendars.get(srcCal.id)!.deletedAt).toBeNull();
    const m = testStore.syncMappings.get(mapping.id)!;
    expect(m.pausedAt).not.toBeNull();
    expect(m.pausedReason).toBe('permission_lost');
  });
});

// ---------------------------------------------------------------------------
// Invariant check: error whose resourceId matches NEITHER mapping calendar → not handled
// ---------------------------------------------------------------------------

describe('handleSourceListFailure — resourceId matches neither calendar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('NotFoundError with a stray resourceId (neither source nor destination) returns false → no counter, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    // Throw NotFoundError with an id that doesn't match either calendar in the mapping.
    // This simulates a destination-event 404 that somehow escaped the engine (or any stray id).
    mockRunSyncMapping.mockRejectedValue(new NotFoundError('some-stray-event-id'));
    const { srcCalId, dstCalId, mappingId } = await makeNonSubscribedMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await runSyncCycle('user-1', null as never, 'poll', null);

    // handleSourceListFailure returns false → no strike on either calendar
    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(0);
    expect(testStore.calendars.get(dstCalId)!.consecutiveListFailures).toBe(0);
    // Mapping not paused
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
  });

  it('PermissionError with a stray resourceId returns false → no counter, no pause', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    mockRunSyncMapping.mockRejectedValue(new PermissionError('some-stray-calendar-id'));
    const { srcCalId, dstCalId, mappingId } = await makeNonSubscribedMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutive403Failures).toBe(0);
    expect(testStore.calendars.get(dstCalId)!.consecutive403Failures).toBe(0);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Subscribed-sync refactor: existing 404 behaviour preserved
// ---------------------------------------------------------------------------

describe('runSubscribedSyncCycle — 404 behaviour preserved after refactor (O.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function makeSubscribedSetup() {
    const account = await mockRepo.upsertAccount({
      provider: 'google',
      email: 'subscribed@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: 1700000000,
      userId: 'user-s1',
      providerAccountId: 'oid-s1',
      providerTenantId: '',
    });

    const srcCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'holiday-ext',
      name: 'Holiday Calendar',
      isWritable: false,
      calendarKind: 'holiday',
    });

    const dstCal = await mockRepo.upsertCalendar({
      accountId: account.id,
      externalId: 'work-ext',
      name: 'Work Calendar',
      isWritable: true,
      calendarKind: 'primary',
    });

    const mapping = await mockRepo.upsertSyncMapping(srcCal.id, dstCal.id);
    return { srcCalId: srcCal.id, mappingId: mapping.id };
  }

  it('NotFoundError 3rd strike → soft-delete + pause(source_deleted) via refactored helper', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeSubscribedSetup();
    mockRunInitialSync.mockRejectedValue(new NotFoundError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarListFailures(srcCalId);
    await mockRepo.incrementCalendarListFailures(srcCalId);

    await runSubscribedSyncCycle('user-s1', null as never, null);

    expect(testStore.calendars.get(srcCalId)!.deletedAt).not.toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedReason).toBe('source_deleted');

    const hist = [...testStore.syncHistory.values()];
    expect(hist[hist.length - 1]!.trigger).toBe('subscribed_poll');
  });

  it('PermissionError 3rd strike via subscribed-sync → pause(permission_lost), no soft-delete', async () => {
    const { runSubscribedSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeSubscribedSetup();
    mockRunInitialSync.mockRejectedValue(new PermissionError(srcCalId));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendar403Failures(srcCalId);
    await mockRepo.incrementCalendar403Failures(srcCalId);

    await runSubscribedSyncCycle('user-s1', null as never, null);

    expect(testStore.calendars.get(srcCalId)!.deletedAt).toBeNull();
    const m = testStore.syncMappings.get(mappingId)!;
    expect(m.pausedReason).toBe('permission_lost');
  });
});
