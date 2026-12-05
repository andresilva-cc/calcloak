/**
 * Incremental: event moved beyond timeMax is deleted, not updated.
 * Window-refresh: orphaned EventLinks are reconciled/deleted,
 *           with a >=80% safety gate that skips deletes and emits Sentry+notification.
 *
 * Scenario IDs: D.15/D.16/D.34/D.35 (moved beyond window), D.11/D.57/D.67 (reconciliation)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

import * as Sentry from '@sentry/node';
import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { RECONCILIATION_GATE_RATIO, runDirectionalSync, runInitialSync } from '../engine.js';
import type { SyncConfig } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Seed a single forward EventLink with the given sourceStart. */
async function seedLink(
  repo: ReturnType<typeof createRepository>,
  mappingId: string,
  sourceEventId: string,
  destEventId: string,
  sourceStart: string,
  direction = 'forward',
): Promise<void> {
  await repo.createEventLink({
    syncMappingId: mappingId,
    sourceEventId,
    destinationEventId: destEventId,
    sourceStart,
    sourceEnd: '2099-12-01T11:00:00Z',
    sourceStatus: 'confirmed',
    recurringEventId: null,
    direction,
  });
}

// ---------------------------------------------------------------------------
// Incremental: moved-beyond-timeMax treated as delete
// ---------------------------------------------------------------------------

describe('incremental sync — event moved beyond timeMax', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;
  let cycleStart: Date;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    // Non-null syncToken → incremental path
    mapping = await createTestMapping(repo, { sourceSyncToken: 'incremental-token' });
    config = makeDefaultConfig({ window_days: 90 });
    cycleStart = new Date('2026-01-01T00:00:00Z');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // D.15: event moved beyond timeMax with an existing link → handleDeleteEvent called
  it('D.15: deletes busy block when event start is beyond timeMax (forward direction)', async () => {
    const timeMaxMs = cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
    const beyondTimeMax = new Date(timeMaxMs + 24 * 60 * 60 * 1000).toISOString(); // 1 day past timeMax
    // Previously-synced start must be WITHIN window so the beyond-window gate activates
    const prevInWindowStart = new Date(cycleStart.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // Pre-seed an EventLink for this event (simulates previously synced, start was in-window)
    await seedLink(repo, mapping.id, 'moved-event', 'dest-moved-event', prevInWindowStart);

    // Incremental update: event now starts beyond timeMax
    const movedEvent = makeEvent({
      id: 'moved-event',
      start: { dateTime: beyondTimeMax },
      end: { dateTime: new Date(timeMaxMs + 25 * 60 * 60 * 1000).toISOString() },
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [movedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValueOnce(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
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
      cycleStart,
    );

    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(1);
    expect(result.updated).toBe(0);

    // EventLink must be removed
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'moved-event', 'forward');
    expect(link).toBeUndefined();
  });

  // D.16: event moved within-window → still updated, not deleted
  it('D.16: updates busy block when event start stays within timeMax', async () => {
    // Use a cycleStart and timeMax that make the event actually within window
    const adjustedCycleStart = new Date('2099-01-01T00:00:00Z');
    const timeMaxMs = adjustedCycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
    const withinWindowDate = new Date(timeMaxMs - 24 * 60 * 60 * 1000).toISOString(); // 1 day before timeMax

    await seedLink(repo, mapping.id, 'within-event', 'dest-within-event', '2099-01-15T10:00:00Z');

    const updatedEvent = makeEvent({
      id: 'within-event',
      start: { dateTime: withinWindowDate },
      end: { dateTime: new Date(new Date(withinWindowDate).getTime() + 3600000).toISOString() },
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [updatedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.updateBusyBlock.mockResolvedValueOnce(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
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
      adjustedCycleStart,
    );

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.updated).toBe(1);
    expect(result.deleted).toBe(0);
  });

  // D.34: ongoing event (start < now < end) moved beyond timeMax → deleted (start is what matters)
  it('D.34: deletes busy block when event start is beyond timeMax (event currently ongoing is irrelevant)', async () => {
    const timeMaxMs = cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
    const beyondStart = new Date(timeMaxMs + 2 * 24 * 60 * 60 * 1000).toISOString();
    const beyondEnd = new Date(timeMaxMs + 3 * 24 * 60 * 60 * 1000).toISOString();

    await seedLink(repo, mapping.id, 'ongoing-moved', 'dest-ongoing-moved', '2026-01-02T10:00:00Z');

    const movedOngoingEvent = makeEvent({
      id: 'ongoing-moved',
      start: { dateTime: beyondStart },
      end: { dateTime: beyondEnd },
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [movedOngoingEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.deleteBusyBlock.mockResolvedValueOnce(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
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
      cycleStart,
    );

    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(result.deleted).toBe(1);
    expect(result.updated).toBe(0);
  });

  // D.35: event with no existing link, start beyond timeMax → no delete. On the incremental
  // path timeMax only restricts the initial window fetch; incremental deltas are applied to
  // all non-stale events, so a new event arriving beyond timeMax IS created. The beyond-window branch
  // does not trigger (no existing link), so the event falls through to handleCreateEvent.
  it('D.35: beyond-timeMax event with no existing link — no delete, busy block IS created (incremental path creates regardless of window)', async () => {
    const timeMaxMs = cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
    const beyondTimeMax = new Date(timeMaxMs + 24 * 60 * 60 * 1000).toISOString();

    // No pre-seeded EventLink

    const newEvent = makeEvent({
      id: 'no-link-event',
      start: { dateTime: beyondTimeMax },
      end: { dateTime: new Date(new Date(beyondTimeMax).getTime() + 3600000).toISOString() },
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [newEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValueOnce('dest-no-link-event');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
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
      cycleStart,
    );

    // Check: no delete (no existing link to clean up)
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // Incremental path: event is not stale, no link → handleCreateEvent fires
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
    expect(result.created).toBe(1);
  });

  // Guard: prevStart < timeMin — event link was created before current window, then
  // event moved to beyond timeMax. The beyond-window condition requires prevStart >= timeMin, so the
  // guard does NOT fire — falls through to handleUpdateEvent (no delete).
  it('guard: prevStart before timeMin — event moved beyond timeMax but is NOT deleted (falls through to update)', async () => {
    const timeMaxMs = cycleStart.getTime() + 90 * 24 * 60 * 60 * 1000;
    const beyondTimeMax = new Date(timeMaxMs + 24 * 60 * 60 * 1000).toISOString();
    // Previous start is BEFORE cycleStart (timeMin), so prevStartMs < timeMinMs
    const beforeWindowStart = new Date(cycleStart.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString();

    await seedLink(repo, mapping.id, 'pre-window-event', 'dest-pre-window', beforeWindowStart);

    const movedEvent = makeEvent({
      id: 'pre-window-event',
      start: { dateTime: beyondTimeMax },
      end: { dateTime: new Date(new Date(beyondTimeMax).getTime() + 3600000).toISOString() },
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [movedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });
    mockProvider.updateBusyBlock.mockResolvedValueOnce(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runDirectionalSync(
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
      cycleStart,
    );

    // Guard: prevStart < timeMin → condition false → no delete
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // Falls through to handleUpdateEvent
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.updated).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Window-refresh: orphaned EventLinks reconciled
// ---------------------------------------------------------------------------

describe('window-refresh reconciliation — orphaned EventLinks deleted', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;
  let cycleStart: Date;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    // Null syncToken → initial-sync / window-refresh path
    mapping = await createTestMapping(repo, { sourceSyncToken: null });
    config = makeDefaultConfig({ window_days: 90 });
    // Use a fixed cycleStart so timeMin/timeMax are predictable
    cycleStart = new Date('2026-01-01T00:00:00Z');

    mockProvider.listManagedEvents.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function makeTimestamp(daysFromCycleStart: number): string {
    return new Date(cycleStart.getTime() + daysFromCycleStart * 24 * 60 * 60 * 1000).toISOString();
  }

  // D.11: in-window EventLink whose source is absent from listEvents → block+link deleted.
  // Use 3 pre-seeded links, return 2 events → 1 orphan = 33% < 80% gate → delete proceeds.
  it('D.11: deletes busy block for in-window EventLink absent from listEvents response', async () => {
    // Seed 3 in-window links (present-a, present-b, orphaned-event)
    await seedLink(repo, mapping.id, 'present-a', 'dest-present-a', makeTimestamp(5));
    await seedLink(repo, mapping.id, 'present-b', 'dest-present-b', makeTimestamp(8));
    await seedLink(repo, mapping.id, 'orphaned-event', 'dest-orphaned', makeTimestamp(10));

    // listEvents returns present-a and present-b but NOT orphaned-event
    // (simulates source deleted during pause / token reset / moved out)
    mockProvider.listEvents.mockResolvedValueOnce({
      events: [
        makeEvent({ id: 'present-a', start: { dateTime: makeTimestamp(5) }, end: { dateTime: makeTimestamp(5.04) } }),
        makeEvent({ id: 'present-b', start: { dateTime: makeTimestamp(8) }, end: { dateTime: makeTimestamp(8.04) } }),
      ],
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValue('noop'); // idempotency guard skips creates for existing links
    mockProvider.deleteBusyBlock.mockResolvedValueOnce(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(result.deleted).toBe(1);

    // Orphaned link removed
    const orphanLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'orphaned-event', 'forward');
    expect(orphanLink).toBeUndefined();

    // Present links still exist
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'present-a', 'forward')).toBeDefined();
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'present-b', 'forward')).toBeDefined();
  });

  // D.57: source event present in listEvents → EventLink kept, no delete
  it('D.57: keeps busy block when source event IS present in listEvents response', async () => {
    const inWindowStart = makeTimestamp(10);

    await seedLink(repo, mapping.id, 'present-event', 'dest-present', inWindowStart);

    const presentEvent = makeEvent({
      id: 'present-event',
      start: { dateTime: inWindowStart },
      end: { dateTime: makeTimestamp(10.04) }, // ~1 hour
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [presentEvent],
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });
    // createBusyBlock: the processInitialSyncEvents skips since link already exists
    mockProvider.createBusyBlock.mockResolvedValue('new-dest');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'present-event', 'forward');
    expect(link).toBeDefined();
  });

  // D.67: first initial sync (no prior links) → reconciliation deletes nothing
  it('D.67: first initial sync with no prior EventLinks — reconciliation is a no-op', async () => {
    // No pre-seeded links
    const newEvent = makeEvent({
      id: 'new-event',
      start: { dateTime: makeTimestamp(5) },
      end: { dateTime: makeTimestamp(5.04) },
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [newEvent],
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });

    let createCallCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      createCallCount++;
      return Promise.resolve(`dest-${String(createCallCount)}`);
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    // Creates 1 block for the new event, deletes 0
    expect(result.created).toBe(1);
    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });

  // >=80% gate: when >=80% of in-window links would be deleted → NO deletes + Sentry emitted
  it('reconciliation gate: skips all deletes and emits Sentry when candidates >= 80% of in-window links', async () => {
    // Seed 5 in-window links
    for (let i = 0; i < 5; i++) {
      await seedLink(
        repo, mapping.id, `event-${String(i)}`, `dest-${String(i)}`, makeTimestamp(i + 1),
      );
    }

    // listEvents returns only 1 event → 4 candidates = 80% of 5 → gate trips
    const singleEvent = makeEvent({
      id: 'event-0',
      start: { dateTime: makeTimestamp(1) },
      end: { dateTime: makeTimestamp(1.04) },
    });

    mockProvider.listEvents.mockResolvedValueOnce({
      events: [singleEvent],
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValue('new-dest');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    // NO deletes
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // Sentry was notified
    expect(Sentry.captureMessage).toHaveBeenCalledOnce();
    const sentryCall = (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(sentryCall[0]).toContain('Window-refresh reconciliation gate');

    // All 5 links still exist
    for (let i = 0; i < 5; i++) {
      const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, `event-${String(i)}`, 'forward');
      expect(link).toBeDefined();
    }
  });

  // Just-below-80% gate: 3 candidates out of 5 in-window links (60%) → deletes proceed
  it('reconciliation gate: proceeds with deletes when candidates < 80% of in-window links', async () => {
    // Seed 5 in-window links
    for (let i = 0; i < 5; i++) {
      await seedLink(
        repo, mapping.id, `below-event-${String(i)}`, `below-dest-${String(i)}`, makeTimestamp(i + 1),
      );
    }

    // listEvents returns 2 events → 3 candidates = 60% of 5 → deletes proceed
    const events = [
      makeEvent({ id: 'below-event-0', start: { dateTime: makeTimestamp(1) }, end: { dateTime: makeTimestamp(1.04) } }),
      makeEvent({ id: 'below-event-1', start: { dateTime: makeTimestamp(2) }, end: { dateTime: makeTimestamp(2.04) } }),
    ];

    mockProvider.listEvents.mockResolvedValueOnce({
      events,
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValue('new-dest');
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    // 3 orphaned links deleted
    expect(result.deleted).toBe(3);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(3);

    // Gate was NOT tripped — Sentry NOT called
    expect(Sentry.captureMessage).not.toHaveBeenCalled();

    // event-0 and event-1 links still exist (seen in response)
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'below-event-0', 'forward')).toBeDefined();
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'below-event-1', 'forward')).toBeDefined();

    // event-2, event-3, event-4 deleted
    for (let i = 2; i <= 4; i++) {
      expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, `below-event-${String(i)}`, 'forward')).toBeUndefined();
    }
  });

  // Multi-page seen-set accumulation: event on page 2 must NOT be treated as an orphan.
  // If seenSourceEventIds were ever reset between pages the event would be phantom-deleted.
  it('reconciliation multi-page: event returned on page 2 is NOT orphan-deleted (seenSourceEventIds accumulates across pages)', async () => {
    const page1EventStart = makeTimestamp(5);
    const page2EventStart = makeTimestamp(10);

    // Seed 2 in-window links — one for each page
    await seedLink(repo, mapping.id, 'page1-event', 'dest-page1', page1EventStart);
    await seedLink(repo, mapping.id, 'page2-event', 'dest-page2', page2EventStart);

    const page1Event = makeEvent({
      id: 'page1-event',
      start: { dateTime: page1EventStart },
      end: { dateTime: makeTimestamp(5.04) },
    });
    const page2Event = makeEvent({
      id: 'page2-event',
      start: { dateTime: page2EventStart },
      end: { dateTime: makeTimestamp(10.04) },
    });

    // Page 1: returns page1-event, signals another page via nextPageToken
    mockProvider.listEvents
      .mockResolvedValueOnce({
        events: [page1Event],
        nextSyncToken: null,
        nextPageToken: 'page-2-token',
      })
      // Page 2: returns page2-event, no further pages
      .mockResolvedValueOnce({
        events: [page2Event],
        nextSyncToken: 'fresh-token',
        nextPageToken: null,
      });
    mockProvider.createBusyBlock.mockResolvedValue('noop');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    // Both events were seen (page 1 + page 2) → no orphan candidates → no deletes
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // Both links survive
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'page1-event', 'forward')).toBeDefined();
    expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'page2-event', 'forward')).toBeDefined();
  });

  // Empty-response guard: provider returns 0 events but we hold in-window links.
  // The gate must trip (skip ALL deletes + Sentry) regardless of the 80% ratio.
  it('reconciliation empty-response guard: skips all deletes and emits Sentry when provider returns 0 events but links exist', async () => {
    // Seed 4 in-window links (all would be candidates at 100% → gate would trip anyway,
    // but the empty-guard fires BEFORE the ratio check and the test asserts on that path)
    for (let i = 0; i < 4; i++) {
      await seedLink(repo, mapping.id, `eg-event-${String(i)}`, `eg-dest-${String(i)}`, makeTimestamp(i + 1));
    }

    // Provider returns an empty event list (simulates silent truncation / provider bug)
    mockProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'fresh-token',
      nextPageToken: null,
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'forward',
    );

    // Empty-response guard: zero deletes
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // Sentry notified
    expect(Sentry.captureMessage).toHaveBeenCalledOnce();
    const sentryCall = (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(sentryCall[0]).toContain('Window-refresh reconciliation gate');

    // All 4 links preserved
    for (let i = 0; i < 4; i++) {
      expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, `eg-event-${String(i)}`, 'forward')).toBeDefined();
    }
  });

  // Verify RECONCILIATION_GATE_RATIO constant
  it('RECONCILIATION_GATE_RATIO is 0.80', () => {
    expect(RECONCILIATION_GATE_RATIO).toBe(0.80);
  });
});
