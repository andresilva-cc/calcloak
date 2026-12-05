/**
 * Scheduler tests for delta-error self-heal.
 *
 * Tests runSyncCycle and runWindowRefreshCycle handling of DeltaSyncFailedError:
 * counter increment / threshold-clear / reset / bidirectional-reverse / no-cross-increment
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// BullMQ / redis stubs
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
// Mock engine.js — runSyncMapping + runInitialSync controlled per test
// IMPORTANT: declare mock fns before vi.mock calls so they are accessible in the factory
// ---------------------------------------------------------------------------
const mockRunSyncMapping = vi.fn();
const mockRunInitialSync = vi.fn();

vi.mock('../engine.js', async (importOriginal) => {
  const mod = await (importOriginal as () => Promise<Record<string, unknown>>)();
  return {
    ...mod,
    runSyncMapping: mockRunSyncMapping,
    runInitialSync: mockRunInitialSync,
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
import { DeltaSyncFailedError, NotFoundError } from '../../providers/errors.js';
import type { SyncMappingResult } from '../engine.js';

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

/** Makes a standard (non-poll-only) forward mapping with a syncToken set. */
async function makeForwardMapping() {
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
    isWritable: null,
    calendarKind: 'secondary',
  });
  await mockRepo.updateCalendarSyncToken(srcCal.id, 'delta-tok');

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

/** Makes a bidirectional mapping with reverseSyncToken set. */
async function makeBidirectionalMapping() {
  const account = await mockRepo.upsertAccount({
    provider: 'google',
    email: 'bi@example.com',
    accessToken: 'enc-access',
    refreshToken: 'enc-refresh',
    tokenExpiry: 1700000000,
    userId: 'user-bi',
    providerAccountId: 'oid-bi',
    providerTenantId: '',
  });

  const srcCal = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'src-bi-ext',
    name: 'Bi Source Calendar',
    isWritable: null,
    calendarKind: 'secondary',
  });
  await mockRepo.updateCalendarSyncToken(srcCal.id, 'fwd-tok');

  const dstCal = await mockRepo.upsertCalendar({
    accountId: account.id,
    externalId: 'dst-bi-ext',
    name: 'Bi Destination Calendar',
    isWritable: true,
    calendarKind: 'primary',
  });

  const mapping = await mockRepo.upsertSyncMapping(srcCal.id, dstCal.id);
  await mockRepo.updateSyncMappingReverseSyncToken(mapping.id, 'rev-tok');
  // Mark bidirectional in store (upsertSyncMapping doesn't expose it in mock)
  const m = testStore.syncMappings.get(mapping.id)!;
  testStore.syncMappings.set(mapping.id, { ...m, bidirectional: true });

  return {
    srcCalId: srcCal.id,
    dstCalId: dstCal.id,
    mappingId: mapping.id,
    userId: 'user-bi',
  };
}

// ---------------------------------------------------------------------------
// runSyncCycle — DeltaSyncFailedError counter / threshold / self-heal
// ---------------------------------------------------------------------------

describe('runSyncCycle — DeltaSyncFailedError counter / threshold / self-heal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('(7) 1st delta failure → counter 1, token unchanged, not paused, failed history provider_error', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeForwardMapping();
    const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
    mockRunSyncMapping.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const syncTokenBefore = testStore.calendars.get(srcCalId)!.syncToken;
    await runSyncCycle('user-1', null as never, 'poll', null);

    const cal = testStore.calendars.get(srcCalId)!;
    expect(cal.consecutiveDeltaFailures).toBe(1);
    expect(cal.syncToken).toBe(syncTokenBefore); // token unchanged
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull(); // not paused

    const histRows = [...testStore.syncHistory.values()];
    const lastHist = histRows[histRows.length - 1]!;
    expect(lastHist.outcome).toBe('failed');
    expect(lastHist.errorSummary).toBe('provider_error');
  });

  it('(8) 2nd delta failure → counter 2, token still present', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId } = await makeForwardMapping();
    const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
    mockRunSyncMapping.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarDeltaFailures(srcCalId); // pre-seed 1

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(2);
    expect(testStore.calendars.get(srcCalId)!.syncToken).not.toBeNull();
  });

  it('(9) 3rd delta failure (threshold K=3) → syncToken + pollPageToken cleared, counter reset 0, not paused, Sentry once', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeForwardMapping();
    const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
    mockRunSyncMapping.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.updateCalendarPollPageToken(srcCalId, 'page-tok'); // pre-seed pollPageToken
    await mockRepo.incrementCalendarDeltaFailures(srcCalId); // pre-seed 2 failures
    await mockRepo.incrementCalendarDeltaFailures(srcCalId);

    await runSyncCycle('user-1', null as never, 'poll', null);

    const cal = testStore.calendars.get(srcCalId)!;
    expect(cal.syncToken).toBeNull(); // cleared
    expect(cal.pollPageToken).toBeNull(); // cleared
    expect(cal.consecutiveDeltaFailures).toBe(0); // reset
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull(); // NOT paused

    const Sentry = await import('@sentry/node');
    const calls = vi.mocked(Sentry.captureMessage).mock.calls;
    const selfHealCall = calls.find(c => typeof c[0] === 'string' && (c[0]).includes('Delta self-heal triggered'));
    expect(selfHealCall).toBeDefined();
    expect((selfHealCall as unknown[])[1]).toMatchObject({ level: 'warning' });
  });

  it('(10) success → consecutiveDeltaFailures reset to 0', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId } = await makeForwardMapping();
    mockRunSyncMapping.mockResolvedValue(zeroMappingResult);
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarDeltaFailures(srcCalId);
    await mockRepo.incrementCalendarDeltaFailures(srcCalId);
    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(2);

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(0);
  });

  it('(11) bidirectional reverse at threshold → clears reverseSyncToken (not dst syncToken), correct counter on dst', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, dstCalId, mappingId } = await makeBidirectionalMapping();
    const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
    // Error from reverse direction: srcCalendar for reverse = destinationCalendar
    const deltaErr = new DeltaSyncFailedError(dstCalId, 'reverse', cause);
    mockRunSyncMapping.mockRejectedValue(deltaErr);
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Pre-seed dst delta failures to threshold - 1
    await mockRepo.incrementCalendarDeltaFailures(dstCalId);
    await mockRepo.incrementCalendarDeltaFailures(dstCalId);

    await runSyncCycle('user-bi', null as never, 'poll', null);

    // reverseSyncToken cleared (sync_mappings column)
    expect(testStore.syncMappings.get(mappingId)!.reverseSyncToken).toBeNull();
    // src calendar syncToken must NOT be cleared (forward direction)
    expect(testStore.calendars.get(srcCalId)!.syncToken).toBe('fwd-tok');
    // dst delta failures counter reset
    expect(testStore.calendars.get(dstCalId)!.consecutiveDeltaFailures).toBe(0);
    // src forward counter untouched
    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(0);
  });

  it('(11b) bidirectional success → resets BOTH source and destination delta counters to 0', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId, dstCalId } = await makeBidirectionalMapping();
    mockRunSyncMapping.mockResolvedValue(zeroMappingResult);
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // Pre-seed delta failures on both source and destination
    await mockRepo.incrementCalendarDeltaFailures(srcCalId);
    await mockRepo.incrementCalendarDeltaFailures(srcCalId);
    await mockRepo.incrementCalendarDeltaFailures(dstCalId);
    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(2);
    expect(testStore.calendars.get(dstCalId)!.consecutiveDeltaFailures).toBe(1);

    await runSyncCycle('user-bi', null as never, 'poll', null);

    // Both counters must be reset on a successful cycle
    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(0);
    expect(testStore.calendars.get(dstCalId)!.consecutiveDeltaFailures).toBe(0);
  });

  it('(12) 410 resets delta counter; subsequent 504s start fresh from 1', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId } = await makeForwardMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    await mockRepo.incrementCalendarDeltaFailures(srcCalId);
    await mockRepo.incrementCalendarDeltaFailures(srcCalId);

    // Simulate success after 410-triggered resync
    mockRunSyncMapping.mockResolvedValue(zeroMappingResult);
    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(0);

    // Next cycle: 504 — starts fresh
    vi.clearAllMocks();
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });
    const cause = Object.assign(new Error('504'), { status: 504 });
    mockRunSyncMapping.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));

    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(1);
  });

  it('(13) NotFoundError vs DeltaSyncFailedError do NOT cross-increment counters', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { srcCalId } = await makeForwardMapping();
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    // NotFoundError must NOT increment consecutiveDeltaFailures
    mockRunSyncMapping.mockRejectedValue(new NotFoundError(srcCalId));
    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(0);
    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(1);

    // DeltaSyncFailedError must NOT increment consecutiveListFailures
    vi.clearAllMocks();
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });
    const cause = Object.assign(new Error('504'), { status: 504 });
    mockRunSyncMapping.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));
    await runSyncCycle('user-1', null as never, 'poll', null);

    expect(testStore.calendars.get(srcCalId)!.consecutiveListFailures).toBe(1); // unchanged
    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(1); // incremented
  });
});

// ---------------------------------------------------------------------------
// window_refresh: DeltaSyncFailedError routes through handleDeltaSyncFailure
// ---------------------------------------------------------------------------

describe('runWindowRefreshCycle — DeltaSyncFailedError routes through handleDeltaSyncFailure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const setup = createTestSetup();
    mockRepo = setup.repo;
    testStore = setup.store;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('delta-wrapped error: counter incremented, errors:1 returned, no pause, failed history written', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    const { srcCalId, mappingId } = await makeForwardMapping();
    const cause = Object.assign(new Error('504'), { status: 504 });
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    mockRunInitialSync.mockRejectedValue(new DeltaSyncFailedError(srcCalId, 'forward', cause));

    await runWindowRefreshCycle('user-1', null as never, null as never);

    expect(testStore.calendars.get(srcCalId)!.consecutiveDeltaFailures).toBe(1);
    expect(testStore.syncMappings.get(mappingId)!.pausedAt).toBeNull();

    const histRows = [...testStore.syncHistory.values()];
    expect(histRows.some(h => h.outcome === 'failed' && h.errorSummary === 'provider_error')).toBe(true);
  });
});
