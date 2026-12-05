/**
 * Tests for cycleStart plumbing.
 *
 * Scenario links:
 *   T.cycle-timing — cycleStart pinned at top of runSyncMapping
 *   T.window-refresh — runWindowRefreshCycle passes its own cycleStart
 *   S.86, S.89 — recurring instances whose start < cycleStart < end must survive
 *   S.126, S.127 — isStaleEvent respects cycleStart, not wall-clock
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runDirectionalSync, runInitialSync, runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe('Regression: recurring instance whose start < cycleStart < end must survive', () => {
  /**
   * The bug: processRecurringParent used `new Date()` for timeMin, which excluded
   * multi-day instances that started before "now" but are still ongoing. This caused
   * the instance to be absent from listInstances response, which caused its EventLink
   * to be deleted and the busy block removed — while the real event was still active.
   *
   * The fix: timeMin = cycleStart.toISOString() (passed as parameter, not fresh Date).
   * A frozen cycleStart in the past means the listInstances call will include instances
   * that started before cycleStart.
   */
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('does NOT delete the busy block for an ongoing multi-day recurring instance (start < cycleStart < end)', async () => {
    // Anchor all dates to real wall-clock so the cycleStart-vs-freshNow distinction matters.
    //
    // Timeline:
    //   instanceStart (4d ago) < cycleStart (3d ago) < instanceEnd (1d ago) < now
    //
    // FIXED code: timeMin = cycleStart (3d ago) → instanceEnd (1d ago) > 3d ago → instance RETURNED
    //   → reconcile keeps the EventLink → deleted === 0  ✓
    //
    // OLD code:   timeMin = new Date() (now)    → instanceEnd (1d ago) > now?  NO → instance EXCLUDED
    //   → reconcile sees it missing → deletes the busy block → assertion fails  ✗
    const cycleStart = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000); // 3 days ago
    const instanceId = 'multi-day-inst_regression';
    const instanceStart = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(); // 4 days ago
    const instanceEnd = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(); // 1 day ago

    // Pre-create an EventLink for this instance (simulates prior sync cycle)
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: instanceId,
      destinationEventId: 'dst-multi-day',
      sourceStart: instanceStart,
      sourceEnd: instanceEnd,
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
      direction: 'forward',
    });

    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const theInstanceEvent = makeEvent({
      id: instanceId,
      start: { dateTime: instanceStart },
      end: { dateTime: instanceEnd },
      recurringEventId: 'recurring-parent-1',
    });

    // Gate on timeMin: the provider only returns the instance if instanceEnd > timeMin.
    // This is how the real Google Calendar API behaves.
    mockProvider.listInstances.mockImplementation((params: { timeMin: string }) =>
      Promise.resolve(new Date(instanceEnd) > new Date(params.timeMin) ? [theInstanceEvent] : []),
    );

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      mapping.sourceCalendar.syncToken,
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // The EventLink must still exist — busy block was NOT deleted
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, instanceId, 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('dst-multi-day');

    // No deletion should have occurred
    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();

    // Confirm timeMin was cycleStart, not a later time
    const listInstancesCall = (mockProvider.listInstances.mock.calls as unknown as Array<[{ timeMin: string; timeMax: string; recurringEventId: string }]>)[0]?.[0];
    expect(listInstancesCall?.timeMin).toBe(cycleStart.toISOString());
  });
});

// ---------------------------------------------------------------------------
// isStaleEvent uses cycleStart, not wall-clock
// ---------------------------------------------------------------------------

describe('isStaleEvent respects cycleStart parameter (not wall-clock)', () => {
  /**
   * Prove that the staleness check is relative to the passed cycleStart,
   * not to the current time. We do this by verifying that runDirectionalSync
   * skips/creates based on a frozen cycleStart.
   *
   * Scenario: cycleStart is set 2 days in the past. An event that ended
   * 25 hours before wall-clock-now would normally be stale (wall-clock cutoff).
   * But relative to a cycleStart set 48h in the past, the same event ended only
   * 1 hour before cycleStart — NOT stale.
   *
   * Covers scenarios S.126, S.127.
   */
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('event stale vs wall-clock-now but NOT stale vs frozen cycleStart is treated as non-stale', async () => {
    const wallClockNow = Date.now();

    // cycleStart frozen to 48h ago
    const cycleStart = new Date(wallClockNow - 48 * 60 * 60 * 1000);

    // Event ended 25h before wall-clock-now.
    // Relative to wall-clock: stale (>24h in past).
    // Relative to cycleStart (48h ago): ended only 23h before cycleStart — NOT stale.
    const eventEnd = new Date(wallClockNow - 25 * 60 * 60 * 1000);
    const eventStart = new Date(wallClockNow - 26 * 60 * 60 * 1000);

    const event = makeEvent({
      id: 'evt-relative-stale',
      start: { dateTime: eventStart.toISOString() },
      end: { dateTime: eventEnd.toISOString() },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [event],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    mockProvider.createBusyBlock.mockResolvedValue('dst-evt');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      mapping.sourceCalendar.syncToken,
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // With cycleStart frozen 48h ago, event ended 25h before wall-clock = 23h before cycleStart
    // 23h < 24h cutoff → NOT stale → should be created
    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  it('event stale vs frozen cycleStart is skipped regardless of wall-clock', async () => {
    const wallClockNow = Date.now();

    // cycleStart frozen to 30 minutes ago (nearly wall-clock)
    const cycleStart = new Date(wallClockNow - 30 * 60 * 1000);

    // Event ended 25h before wall-clock-now → also 25h before cycleStart (give or take 30min)
    // 25h > 24h cutoff → stale vs cycleStart → should be skipped
    const eventEnd = new Date(wallClockNow - 25 * 60 * 60 * 1000);
    const eventStart = new Date(wallClockNow - 26 * 60 * 60 * 1000);

    const event = makeEvent({
      id: 'evt-stale-vs-cyclestart',
      start: { dateTime: eventStart.toISOString() },
      end: { dateTime: eventEnd.toISOString() },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [event],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      mapping.sourceCalendar.syncToken,
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // stale vs cycleStart → skipped
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Plumbing: runInitialSync uses cycleStart for timeMin
// ---------------------------------------------------------------------------

describe('runInitialSync plumbing: cycleStart drives timeMin and timeMax', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSourceCal = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSourceCal };
  });

  it('passes cycleStart.toISOString() as timeMin to listEvents', async () => {
    const cycleStart = new Date('2030-01-15T09:00:00Z');

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig({ window_days: 90 }),
      cycleStart,
    );

    const callArgs = (mockProvider.listEvents.mock.calls as unknown as Array<[{ timeMin: string; timeMax: string }]>)[0]?.[0];
    expect(callArgs?.timeMin).toBe('2030-01-15T09:00:00.000Z');

    // timeMax = cycleStart + 90 days
    const expectedTimeMax = new Date(cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    expect(callArgs?.timeMax).toBe(expectedTimeMax);
  });
});

// ---------------------------------------------------------------------------
// Plumbing: processRecurringParent uses cycleStart for timeMin
// ---------------------------------------------------------------------------

describe('processRecurringParent plumbing: cycleStart drives listInstances timeMin', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('listInstances receives timeMin = cycleStart.toISOString(), not a later time', async () => {
    // Frozen cycleStart — 1 day in the past
    const cycleStart = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    mockProvider.listInstances.mockResolvedValue([]);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      mapping.sourceCalendar.syncToken,
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig({ window_days: 90 }),
      cycleStart,
    );

    const listInstancesCall = (mockProvider.listInstances.mock.calls as unknown as Array<[{ timeMin: string; timeMax: string }]>)[0]?.[0];

    // timeMin must equal the frozen cycleStart, not wall-clock-now
    expect(listInstancesCall?.timeMin).toBe(cycleStart.toISOString());

    // timeMax must be cycleStart + window_days
    const expectedTimeMax = new Date(cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    expect(listInstancesCall?.timeMax).toBe(expectedTimeMax);

    // Crucially, timeMin must NOT be later than cycleStart (i.e., not wall-clock-now)
    const wallClockNow = new Date();
    const timeDiff = wallClockNow.getTime() - cycleStart.getTime();
    expect(timeDiff).toBeGreaterThan(0); // cycleStart is in the past
    // timeMin is cycleStart, so it is 24h behind wall-clock
    expect(new Date(listInstancesCall!.timeMin).getTime()).toBeLessThan(wallClockNow.getTime() - 1000);
  });
});

// ---------------------------------------------------------------------------
// runSyncMapping pins its own cycleStart internally
// ---------------------------------------------------------------------------

describe('runSyncMapping: pins cycleStart internally and threads it consistently', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;

  beforeEach(() => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
  });

  it('all listInstances calls within a single runSyncMapping use the same timeMin', async () => {
    // Two recurring parent events in one cycle — both processRecurringParent calls
    // must receive the same cycleStart, proving the internal pin is consistent across calls.
    const mapping = await createTestMapping(repo);

    const parent1 = makeEvent({ id: 'parent-1', isRecurringParent: true });
    const parent2 = makeEvent({ id: 'parent-2', isRecurringParent: true });

    mockProvider.listEvents.mockResolvedValue({
      events: [parent1, parent2],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    mockProvider.listInstances.mockResolvedValue([]);

    await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    const calls = mockProvider.listInstances.mock.calls as unknown as Array<[{ timeMin: string }]>;
    expect(calls).toHaveLength(2);

    const timeMin1 = calls[0]?.[0]?.timeMin;
    const timeMin2 = calls[1]?.[0]?.timeMin;

    expect(timeMin1).toBeDefined();
    expect(timeMin2).toBeDefined();
    // Both calls must use the same cycleStart — same timeMin value.
    // The behavioral consequence (instance not deleted) is tested in the regression describe below.
    expect(timeMin1).toBe(timeMin2);
  });
});

// ---------------------------------------------------------------------------
// Regression via runSyncMapping
// ---------------------------------------------------------------------------

describe('Regression via runSyncMapping: in-progress instance is NOT deleted', () => {
  /**
   * Same guard as the runDirectionalSync test above, but exercised through the
   * public runSyncMapping entry point which pins its own cycleStart = new Date().
   *
   * For runSyncMapping, cycleStart IS approximately now, so we need an instance
   * that straddles now: start in the past, end in the future (start < now < end).
   * The gated listInstances mock returns the instance only when timeMin <= instanceEnd.
   * With cycleStart ≈ now and instanceEnd in the future: instanceEnd > timeMin → returned.
   * With the OLD bug (timeMin = new Date() inside processRecurringParent, called after
   * cycleStart): in fast tests the difference is negligible, so we make the instance
   * end 30 days in the future to guarantee instanceEnd > any reasonable timeMin.
   *
   * The critical structural guard: the mock gates on timeMin, so if timeMin were set
   * to a date AFTER instanceEnd, the instance would be absent and the busy block deleted.
   */
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;

  beforeEach(() => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
  });

  it('does NOT delete the busy block for an instance that spans now (start < now < end)', async () => {
    const instanceId = 'in-progress-inst';
    const instanceStart = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(); // 2 days ago
    const instanceEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days future

    const mapping = await createTestMapping(repo);

    // Pre-create an EventLink (simulates prior sync cycle)
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: instanceId,
      destinationEventId: 'dst-in-progress',
      sourceStart: instanceStart,
      sourceEnd: instanceEnd,
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-rsmapping',
      direction: 'forward',
    });

    const parentEvent = makeEvent({
      id: 'recurring-parent-rsmapping',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const theInstanceEvent = makeEvent({
      id: instanceId,
      start: { dateTime: instanceStart },
      end: { dateTime: instanceEnd },
      recurringEventId: 'recurring-parent-rsmapping',
    });

    // Gate on timeMin: instance returned only when instanceEnd > timeMin.
    // Since instanceEnd is 30 days in the future, any sane timeMin will include it.
    // If timeMin were set to a date after instanceEnd, it would be excluded.
    mockProvider.listInstances.mockImplementation((params: { timeMin: string }) =>
      Promise.resolve(new Date(instanceEnd) > new Date(params.timeMin) ? [theInstanceEvent] : []),
    );

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // The EventLink must still exist — busy block was NOT deleted
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, instanceId, 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('dst-in-progress');

    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });
});
