/**
 * Q8 — Bulk-delete safety threshold tests.
 *
 * Trip condition: deltaDeletes >= 50 AND deltaDeletes >= 40% of eventLinkCount.
 * On trip: mapping is auto-paused (safety_threshold), syncToken NOT advanced,
 *          no provider writes, Sentry notified, notification inserted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

import * as Sentry from '@sentry/node';
import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { CircuitBreakerError } from '../errors.js';
import { SAFETY_DELETE_RATIO, SAFETY_MIN_DELETES, runDirectionalSync, runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';
import type { SyncConfig } from '../engine.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a cancelled event (not recurring, not managed). */
function makeCancelledEvent(id: string) {
  return makeEvent({ id, status: 'cancelled', isCalcloakManaged: false, isRecurringParent: false });
}

/**
 * Pre-populate N event links for the given mapping+direction so that
 * countEventLinksByMappingAndDirection returns N and the gate can evaluate.
 */
async function seedEventLinks(
  repo: ReturnType<typeof createRepository>,
  mappingId: string,
  destCalExternalId: string,
  direction: string,
  count: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const sourceEventId = `seeded-event-${String(i)}`;
    await repo.createEventLink({
      syncMappingId: mappingId,
      sourceEventId,
      destinationEventId: `dest-event-${String(i)}`,
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: null,
      direction,
    });
    ids.push(sourceEventId);
  }
  return ids;
}

/**
 * Seed a single EventLink whose recurringEventId matches `parentId`.
 * Needed to make getEventLinksByRecurringEventIdAndDirection return a non-empty
 * result so the engine counts the recurring parent as a genuine delta-delete.
 */
async function seedRecurringInstanceLink(
  repo: ReturnType<typeof createRepository>,
  mappingId: string,
  parentId: string,
  direction: string,
  index: number,
): Promise<void> {
  await repo.createEventLink({
    syncMappingId: mappingId,
    sourceEventId: `${parentId}-instance-${String(index)}`,
    destinationEventId: `dest-instance-${String(index)}`,
    sourceStart: '2099-12-01T10:00:00Z',
    sourceEnd: '2099-12-01T11:00:00Z',
    sourceStatus: 'confirmed',
    recurringEventId: parentId,
    direction,
  });
}

/**
 * Seed N instance EventLinks for a single recurring series (all with recurringEventId = parentId).
 * Returns the count seeded (= N). Used to make eventLinkCount = N with a single series.
 */
async function seedRecurringSeriesLinks(
  repo: ReturnType<typeof createRepository>,
  mappingId: string,
  parentId: string,
  direction: string,
  count: number,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await seedRecurringInstanceLink(repo, mappingId, parentId, direction, i);
  }
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Q8: bulk-delete safety threshold', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    // Use a non-null syncToken so runDirectionalSync takes the incremental path
    mapping = await createTestMapping(repo, { sourceSyncToken: 'incremental-token' });
    config = makeDefaultConfig();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ── TRIP case ─────────────────────────────────────────────────────────────

  it('(a) trips when 50 cancellations >= 50 and >= 40% of 100 eventLinks — applies nothing, token not advanced, mapping paused', async () => {
    // Seed 100 existing event links (the ones about to be "deleted")
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 100);

    // Return 50 cancelled events (all have existing links)
    const cancelledEvents = seededIds.slice(0, 50).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'new-token-should-not-be-stored',
      nextPageToken: null,
    });

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    // Gate tripped
    expect(outcome.safetyTripped).toBe(true);
    if (!outcome.safetyTripped) return;
    expect(outcome.deltaDeletes).toBe(50);
    expect(outcome.eventLinkCount).toBe(100);

    // No provider write methods called
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();

    // result counters unchanged (nothing applied)
    expect(result.deleted).toBe(0);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);

    // Mapping is now paused with reason = 'safety_threshold'
    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).not.toBeNull();
    expect(updatedMapping?.pausedReason).toBe('safety_threshold');

    // Sentry instrumented
    expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledOnce();
    const [, sentryOpts] = (vi.mocked(Sentry.captureMessage).mock.calls as unknown as [string, { tags: { mapping_id: string }; extra: Record<string, unknown> }][])[0]!;
    expect(sentryOpts.tags.mapping_id).toBe(mapping.id);
    expect(sentryOpts.extra['deltaDeletes']).toBe(50);
    expect(sentryOpts.extra['eventLinkCount']).toBe(100);
  });

  // ── NO-TRIP: absolute threshold not met ───────────────────────────────────

  it('(b) does NOT trip when 50 cancellations but eventLinkCount 200 (25% < 40%) — applies normally', async () => {
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 200);
    const cancelledEvents = seededIds.slice(0, 50).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(false);

    // deleteBusyBlock was called 50 times (Pass 2 ran)
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(50);
    expect(result.deleted).toBe(50);

    // Mapping NOT paused
    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).toBeNull();

    // Sentry NOT called
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  // ── NO-TRIP: absolute count not met ──────────────────────────────────────

  it('(c) does NOT trip when 40 cancellations with eventLinkCount 50 (80% but <50 absolute)', async () => {
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 50);
    const cancelledEvents = seededIds.slice(0, 40).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(false);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(40);
    expect(result.deleted).toBe(40);

    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).toBeNull();
  });

  // ── Recurring parent counts as 1 ─────────────────────────────────────────

  it('(d) recurring parent cancellation counts as 1 even with 60 instances — does NOT trip', async () => {
    // Discriminating setup: seed 60 instance links for ONE series.
    // eventLinkCount = 60 (all 60 links belong to this series).
    // Provider returns 1 cancelled recurring PARENT.
    //
    // Regression table:
    //   engine counts parent as 60 (per-instance): deltaDeletes=60 >=50 AND 60/60=100%>=40% → TRIPS   → test fails ✓
    //   engine counts parent as 1  (correct):       deltaDeletes=1  < 50                    → no trip → test passes ✓
    //   engine counts parent as 0  (no series found): deltaDeletes=0 < 50                  → no trip → false witness (known limitation: deltaDeletes not exposed on no-trip branch)
    await seedRecurringSeriesLinks(repo, mapping.id, 'recurring-parent-1', 'forward', SAFETY_MIN_DELETES + 10);

    const recurringParentCancelled = makeEvent({
      id: 'recurring-parent-1',
      status: 'cancelled',
      isRecurringParent: true,
      isCalcloakManaged: false,
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [recurringParentCancelled],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.listInstances.mockResolvedValue([]);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    // deltaDeletes=1 (parent counted as 1), eventLinkCount=60 → 1/60=1.7% < 40% → no trip.
    // If the engine counted per-instance (60) it would have tripped — caught by this assertion.
    expect(outcome.safetyTripped).toBe(false);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).toBeNull();
  });

  // ── Normal small cycle ────────────────────────────────────────────────────

  it('(e) normal small cycle — applies events, token advances', async () => {
    // No existing links — just some new events to create
    mockProvider.listEvents.mockResolvedValueOnce({
      events: [
        makeEvent({ id: 'new-ev-1' }),
        makeEvent({ id: 'new-ev-2' }),
      ],
      nextSyncToken: 'next-token-123',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValue('dest-ev-id');

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(false);
    if (outcome.safetyTripped) return;
    expect(outcome.newSyncToken).toBe('next-token-123');
    expect(result.created).toBe(2);

    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).toBeNull();
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  // ── On trip: token NOT advanced, Pass 2 writes never happened ─────────────

  it('(f) on trip: syncToken NOT advanced and Pass 2 writes never executed', async () => {
    // Seed 120 links; return 60 cancellations (50% >= 40% and >=50) → trip
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 120);
    const cancelledEvents = seededIds.slice(0, 60).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'should-not-be-returned-to-caller',
      nextPageToken: null,
    });

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    // Trip confirmed
    expect(outcome.safetyTripped).toBe(true);

    // No provider writes
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();

    // The 60 event links are STILL in the DB (nothing was deleted)
    let count = 0;
    for (const id of seededIds.slice(0, 60)) {
      const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, id, 'forward');
      if (link) count++;
    }
    expect(count).toBe(60);
  });

  // ── Resume one-shot bypass (regression guard) ──────────────────────────────

  it('(g) resume one-shot bypass: after unpause, next cycle bypasses gate and clears override; third cycle trips again', async () => {
    // ── Cycle 1: trip ──────────────────────────────────────────────────────
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 100);
    const cancelledEvents = seededIds.slice(0, 60).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'stale-token',
      nextPageToken: null,
    });

    const mappingForCycle1: SyncMappingWithCalendars = {
      ...mapping,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'incremental-token' },
    };

    const r1 = await runSyncMapping(mappingForCycle1, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    expect(r1.safetyTripped).toBeDefined();

    // Mapping is paused with reason='safety_threshold'
    const pausedMapping = await repo.getSyncMappingById(mapping.id);
    expect(pausedMapping?.pausedAt).not.toBeNull();
    expect(pausedMapping?.pausedReason).toBe('safety_threshold');
    expect(pausedMapping?.safetyOverride).toBeFalsy();

    // ── Unpause: sets safetyOverride=true ──────────────────────────────────
    await repo.unpauseSyncMapping(mapping.id);

    const resumedMapping = await repo.getSyncMappingById(mapping.id);
    expect(resumedMapping?.pausedAt).toBeNull();
    expect(resumedMapping?.safetyOverride).toBe(true);

    // ── Cycle 2: same stale token, same 60 cancellations — bypass fires ───
    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'new-token-after-resume',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    // Rebuild SyncMappingWithCalendars from the freshly-unpaused state
    const mappingForCycle2: SyncMappingWithCalendars = {
      ...resumedMapping!,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'incremental-token' },
      destinationCalendar: mapping.destinationCalendar,
    };

    const r2 = await runSyncMapping(mappingForCycle2, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    // Gate bypassed: safetyTripped NOT set on result
    expect(r2.safetyTripped).toBeUndefined();
    // Pass 2 ran: deleteBusyBlock was called for the 60 cancellations
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(60);

    // Override is now CLEARED (one-shot consumed)
    const afterCycle2 = await repo.getSyncMappingById(mapping.id);
    expect(afterCycle2?.safetyOverride).toBeFalsy();
    // Token advanced
    const srcCalAfterCycle2 = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCalAfterCycle2?.syncToken).toBe('new-token-after-resume');

    // ── Cycle 3: fresh large cancellation delta — trips again ──────────────
    // Seed 100 more links with distinct IDs to avoid unique-constraint conflict
    const newIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const sourceEventId = `cycle3-event-${String(i)}`;
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId,
        destinationEventId: `cycle3-dest-${String(i)}`,
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        recurringEventId: null,
        direction: 'forward',
      });
      newIds.push(sourceEventId);
    }
    const newCancellations = newIds.slice(0, 60).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: newCancellations,
      nextSyncToken: 'should-not-store-3',
      nextPageToken: null,
    });

    const mappingForCycle3: SyncMappingWithCalendars = {
      ...afterCycle2!,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'new-token-after-resume' },
      destinationCalendar: mapping.destinationCalendar,
    };

    const r3 = await runSyncMapping(mappingForCycle3, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    // Gate trips again (bypass was strictly one-shot)
    expect(r3.safetyTripped).toBeDefined();
    const afterCycle3 = await repo.getSyncMappingById(mapping.id);
    expect(afterCycle3?.pausedAt).not.toBeNull();
    expect(afterCycle3?.pausedReason).toBe('safety_threshold');
  });

  // ── OOM buffer cap ────────────────────────────────────────────────────────

  it('(h) exceeding max_buffered_events throws CircuitBreakerError and does NOT advance the persisted syncToken', async () => {
    const cappedConfig = makeDefaultConfig({ max_buffered_events: 3 });

    // Return 5 plain (non-cancelled) events — more than the buffer cap of 3
    mockProvider.listEvents.mockResolvedValueOnce({
      events: [
        makeEvent({ id: 'ev-1' }),
        makeEvent({ id: 'ev-2' }),
        makeEvent({ id: 'ev-3' }),
        makeEvent({ id: 'ev-4' }),
        makeEvent({ id: 'ev-5' }),
      ],
      nextSyncToken: 'should-not-store',
      nextPageToken: null,
    });

    // Record the token persisted in the DB before the cycle
    const srcCalBefore = await repo.getCalendarById(mapping.sourceCalendar.id);
    const tokenBefore = srcCalBefore?.syncToken;

    const mappingForCycle: SyncMappingWithCalendars = {
      ...mapping,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'incremental-token' },
    };

    // runSyncMapping re-throws CircuitBreakerError after catching it — real persistence path
    await expect(
      runSyncMapping(mappingForCycle, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, cappedConfig),
    ).rejects.toThrow(CircuitBreakerError);

    // Token NOT advanced in DB — runSyncMapping must NOT call updateCalendarSyncToken before re-throwing
    const srcCalAfter = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCalAfter?.syncToken).toBe(tokenBefore);

    // No provider writes occurred
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
  });

  // ── Token-not-advanced via real persistence path (extends (f)) ──────

  it('(i) end-to-end: token NOT persisted on trip, token IS persisted on normal cycle', async () => {
    // ── Trip scenario ──────────────────────────────────────────────────────
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 120);
    const cancelledEvents = seededIds.slice(0, 60).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'should-not-be-persisted',
      nextPageToken: null,
    });

    const mappingForTrip: SyncMappingWithCalendars = {
      ...mapping,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'incremental-token' },
    };

    await runSyncMapping(mappingForTrip, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);

    // Token NOT advanced — still the original 'incremental-token'
    const srcCalAfterTrip = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCalAfterTrip?.syncToken).toBe('incremental-token');

    // ── Normal cycle: unpause and let Pass 2 run with a clean new token ────
    await repo.unpauseSyncMapping(mapping.id);
    const unpaused = await repo.getSyncMappingById(mapping.id);

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'advanced-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const mappingForNormal: SyncMappingWithCalendars = {
      ...unpaused!,
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'incremental-token' },
      destinationCalendar: mapping.destinationCalendar,
    };

    await runSyncMapping(mappingForNormal, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);

    // Token IS advanced to 'advanced-token'
    const srcCalAfterNormal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCalAfterNormal?.syncToken).toBe('advanced-token');
  });

  // ── cancelled events WITHOUT existing link don't count ───────────────────

  it('cancelled events without an existing EventLink are not counted in deltaDeletes', async () => {
    // eventLinkCount = 5; only 3 of 60 cancelled events have existing links → 3 < 50 → no trip
    await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 5);

    // 60 cancelled events, but only 3 have seeded links above
    const seededIds = (await repo.getEventLinksByMappingId(mapping.id)).map(l => l.sourceEventId);
    const cancelledWithLinks = seededIds.slice(0, 3).map(id => makeCancelledEvent(id));
    const cancelledNoLinks = Array.from({ length: 57 }, (_, i) => makeCancelledEvent(`ghost-${String(i)}`));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [...cancelledWithLinks, ...cancelledNoLinks],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(false);
    // Only 3 actual deletes (the ones with links)
    expect(result.deleted).toBe(3);
  });

  // ── Exact ratio boundary ──────────────────────────────────────────────────

  it(`(j) trips at EXACTLY the ratio boundary: ${String(SAFETY_MIN_DELETES)} deletes / 125 links = ${String(SAFETY_DELETE_RATIO * 100)}%`, async () => {
    // 50/125 = 0.40 exactly — both conditions met at the edge
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 125);
    const cancelledEvents = seededIds.slice(0, SAFETY_MIN_DELETES).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'should-not-store',
      nextPageToken: null,
    });

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(true);
    if (!outcome.safetyTripped) return;
    expect(outcome.deltaDeletes).toBe(SAFETY_MIN_DELETES);
    expect(outcome.eventLinkCount).toBe(125);
  });

  it('(k) does NOT trip just below ratio boundary: 49 deletes / 125 links = 39.2% < 40%', async () => {
    // 49/125 = 39.2% — just below the ratio threshold; absolute count also just below
    const seededIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'forward', 125);
    const cancelledEvents = seededIds.slice(0, SAFETY_MIN_DELETES - 1).map(id => makeCancelledEvent(id));

    mockProvider.listEvents.mockResolvedValueOnce({
      events: cancelledEvents,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      config,
      new Date(),
    );

    expect(outcome.safetyTripped).toBe(false);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(SAFETY_MIN_DELETES - 1);
    const updatedMapping = await repo.getSyncMappingById(mapping.id);
    expect(updatedMapping?.pausedAt).toBeNull();
  });

  // ── Bidirectional reverse-trip resume regression (guards fix for Arch W2) ──

  it('(l) bidirectional: reverse-trip resume bypass applies to reverse direction — does NOT re-trip; third cycle trips again', async () => {
    // ── Setup: bidirectional mapping with both sync tokens set ────────────────
    // The source calendar has syncToken='forward-token' (from beforeEach setup).
    // Set reverseSyncToken='reverse-token' to enable the incremental reverse path.
    const seededReverseIds = await seedEventLinks(repo, mapping.id, mapping.destinationCalendar.externalId, 'reverse', 100);
    const reverseCancellations = seededReverseIds.slice(0, 60).map(id => makeCancelledEvent(id));

    const biMapping: SyncMappingWithCalendars = {
      ...mapping,
      bidirectional: true,
      reverseSyncToken: 'reverse-token',
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'forward-token' },
    };

    // ── Cycle 1: forward runs fine, reverse trips ─────────────────────────────
    // Forward: empty events list → advances to 'fwd-token-1'
    // Reverse: 60 cancellations from the reverse-seeded links → trips
    mockProvider.listEvents
      .mockResolvedValueOnce({ events: [], nextSyncToken: 'fwd-token-1', nextPageToken: null })
      .mockResolvedValueOnce({ events: reverseCancellations, nextSyncToken: 'should-not-store', nextPageToken: null });

    const r1 = await runSyncMapping(biMapping, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    expect(r1.safetyTripped).toBeDefined();

    // Mapping is paused with reason='safety_threshold'
    const pausedMapping1 = await repo.getSyncMappingById(mapping.id);
    expect(pausedMapping1?.pausedAt).not.toBeNull();
    expect(pausedMapping1?.pausedReason).toBe('safety_threshold');
    expect(pausedMapping1?.safetyOverride).toBeFalsy();

    // Forward token WAS advanced (forward ran before reverse tripped)
    const srcCalAfterCycle1 = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCalAfterCycle1?.syncToken).toBe('fwd-token-1');

    // ── Unpause: safetyOverride=true ─────────────────────────────────────────
    await repo.unpauseSyncMapping(mapping.id);
    const unpaused = await repo.getSyncMappingById(mapping.id);
    expect(unpaused?.safetyOverride).toBe(true);

    // ── Cycle 2: override applies to reverse — does NOT re-trip ──────────────
    mockProvider.listEvents
      .mockResolvedValueOnce({ events: [], nextSyncToken: 'fwd-token-2', nextPageToken: null })
      .mockResolvedValueOnce({ events: reverseCancellations, nextSyncToken: 'rev-token-2', nextPageToken: null });
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const mappingForCycle2: SyncMappingWithCalendars = {
      ...unpaused!,
      bidirectional: true,
      reverseSyncToken: 'reverse-token',
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'fwd-token-1' },
      destinationCalendar: mapping.destinationCalendar,
    };

    const r2 = await runSyncMapping(mappingForCycle2, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    // Reverse gate bypassed: safetyTripped NOT set
    expect(r2.safetyTripped).toBeUndefined();
    // Reverse deletes applied: 60 deleteBusyBlock calls
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(60);

    // Override consumed, mapping unpaused
    const afterCycle2 = await repo.getSyncMappingById(mapping.id);
    expect(afterCycle2?.safetyOverride).toBeFalsy();
    expect(afterCycle2?.pausedAt).toBeNull();

    // Reverse token advanced
    const mappingAfterCycle2 = await repo.getSyncMappingById(mapping.id);
    expect(mappingAfterCycle2?.reverseSyncToken).toBe('rev-token-2');

    // ── Cycle 3: fresh reverse mass-delete — trips again (override was one-shot) ──
    // Seed 100 more reverse links so the count is high enough to trip again
    const newReverseIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const sourceEventId = `rev-cycle3-${String(i)}`;
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId,
        destinationEventId: `rev-cycle3-dest-${String(i)}`,
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        recurringEventId: null,
        direction: 'reverse',
      });
      newReverseIds.push(sourceEventId);
    }
    const newReverseCancellations = newReverseIds.slice(0, 60).map(id => makeCancelledEvent(id));

    mockProvider.listEvents
      .mockResolvedValueOnce({ events: [], nextSyncToken: 'fwd-token-3', nextPageToken: null })
      .mockResolvedValueOnce({ events: newReverseCancellations, nextSyncToken: 'should-not-store-3', nextPageToken: null });

    const mappingForCycle3: SyncMappingWithCalendars = {
      ...afterCycle2!,
      bidirectional: true,
      reverseSyncToken: 'rev-token-2',
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'fwd-token-2' },
      destinationCalendar: mapping.destinationCalendar,
    };

    const r3 = await runSyncMapping(mappingForCycle3, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    expect(r3.safetyTripped).toBeDefined();
    const afterCycle3 = await repo.getSyncMappingById(mapping.id);
    expect(afterCycle3?.pausedAt).not.toBeNull();
    expect(afterCycle3?.pausedReason).toBe('safety_threshold');
  });
});

// Import the SyncResult type inline for test local use
type SyncResult = {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  errors: number;
  reused: number;
  restored: number;
  reverted: number;
};
