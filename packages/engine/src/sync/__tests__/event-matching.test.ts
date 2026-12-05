import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import logger from '../../lib/logger.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('runSyncMapping — event matching (create, update, delete)', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  // Scenario 1: new event -> create
  it('creates a busy block for a new event', async () => {
    const newEvent = makeEvent({ id: 'new-1' });

    mockProvider.listEvents.mockResolvedValue({
      events: [newEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(expect.objectContaining({
      calendarId: 'dst-cal-external',
      start: { dateTime: '2099-12-01T10:00:00Z' },
      end: { dateTime: '2099-12-01T11:00:00Z' },
      sourceEventId: 'new-1',
    }));

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'new-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('mock-destination-event-id');
  });

  // Scenario 2: times changed -> update (patch)
  it('updates a busy block via patch when times change', async () => {
    // Pre-create an EventLink with old times
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    // Event comes back with new times
    const updatedEvent = makeEvent({
      id: 'event-1',
      start: { dateTime: '2099-12-01T14:00:00Z' },
      end: { dateTime: '2099-12-01T15:00:00Z' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [updatedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.updated).toBe(1);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
      start: { dateTime: '2099-12-01T14:00:00Z' },
      end: { dateTime: '2099-12-01T15:00:00Z' },
      currentIsAllDay: false,
    });
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();

    // Verify EventLink was updated
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link!.sourceStart).toBe('2099-12-01T14:00:00Z');
    expect(link!.sourceEnd).toBe('2099-12-01T15:00:00Z');
    expect(link!.sourceStatus).toBe('confirmed');
  });

  // Scenario 3: event type changed (all-day <-> timed) -> delete + recreate
  it('deletes and recreates busy block when event changes from timed to all-day', async () => {
    // Pre-create an EventLink for a timed event
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    // Event changes to all-day
    const allDayEvent = makeEvent({
      id: 'event-1',
      start: { date: '2099-12-01' },
      end: { date: '2099-12-02' },
    });

    mockProvider.createBusyBlock.mockResolvedValue('new-dst-event-1');

    mockProvider.listEvents.mockResolvedValue({
      events: [allDayEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(1);
    expect(result.created).toBe(1);
    expect(result.updated).toBe(0);

    // Old busy block was deleted
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
    });

    // New busy block was created with all-day format
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      start: { date: '2099-12-01' },
      end: { date: '2099-12-02' },
      sourceEventId: 'event-1',
      busyBlockType: 'default',
    });

    // updateBusyBlock was NOT called
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();

    // EventLink was updated with new destination ID and times
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link!.destinationEventId).toBe('new-dst-event-1');
    expect(link!.sourceStart).toBe('2099-12-01');
    expect(link!.sourceEnd).toBe('2099-12-02');
  });

  it('deletes and recreates busy block when event changes from all-day to timed', async () => {
    // Pre-create an EventLink for an all-day event
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01',
      sourceEnd: '2099-12-02',
      sourceStatus: 'confirmed',
    });

    // Event changes to timed
    const timedEvent = makeEvent({
      id: 'event-1',
      start: { dateTime: '2099-12-01T09:00:00Z' },
      end: { dateTime: '2099-12-01T10:00:00Z' },
    });

    mockProvider.createBusyBlock.mockResolvedValue('new-dst-event-1');

    mockProvider.listEvents.mockResolvedValue({
      events: [timedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(1);
    expect(result.created).toBe(1);

    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
    });

    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      start: { dateTime: '2099-12-01T09:00:00Z' },
      end: { dateTime: '2099-12-01T10:00:00Z' },
      sourceEventId: 'event-1',
      busyBlockType: 'default',
    });

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link!.destinationEventId).toBe('new-dst-event-1');
    expect(link!.sourceStart).toBe('2099-12-01T09:00:00Z');
  });

  // Scenario 4: cancelled -> delete
  it('deletes busy block when event is cancelled', async () => {
    // Pre-create an EventLink
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    const cancelledEvent = makeEvent({
      id: 'event-1',
      status: 'cancelled',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [cancelledEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(1);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
    });

    // EventLink should be removed
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link).toBeUndefined();
  });

  it('logs a warning but does not throw when cancelled event has no EventLink', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');

    const cancelledEvent = makeEvent({
      id: 'orphan-cancelled',
      status: 'cancelled',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [cancelledEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.errors).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sourceEventId: 'orphan-cancelled' }),
      expect.stringContaining('no EventLink'),
    );

    warnSpy.mockRestore();
  });

  // Status-only change: same times, different status -> update
  it('updates busy block when only status changes (tentative -> confirmed)', async () => {
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'tentative',
    });

    const confirmedEvent = makeEvent({
      id: 'event-1',
      status: 'confirmed',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [confirmedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
      start: { dateTime: '2099-12-01T10:00:00Z' },
      end: { dateTime: '2099-12-01T11:00:00Z' },
      currentIsAllDay: false,
    });

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link!.sourceStatus).toBe('confirmed');
  });

  // Scenario 5: opaque -> transparent -> delete busy block
  it('deletes busy block when event transitions from opaque to transparent', async () => {
    // Pre-create an EventLink for an opaque event
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    // Event now comes back as transparent
    const transparentEvent = makeEvent({
      id: 'event-1',
      transparency: 'transparent',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [transparentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: false }),
    );

    expect(result.deleted).toBe(1);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-event-1',
    });

    // EventLink should be removed
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link).toBeUndefined();
  });

  // Scenario 6: transparent -> opaque -> create busy block
  it('creates a busy block when event transitions from transparent to opaque', async () => {
    // No EventLink exists (previously transparent, was never synced)
    const opaqueEvent = makeEvent({
      id: 'event-1',
      transparency: 'opaque',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [opaqueEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: false }),
    );

    expect(result.created).toBe(1);
    expect(result.deleted).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(expect.objectContaining({
      calendarId: 'dst-cal-external',
      start: { dateTime: '2099-12-01T10:00:00Z' },
      end: { dateTime: '2099-12-01T11:00:00Z' },
      sourceEventId: 'event-1',
    }));

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'event-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('mock-destination-event-id');
  });

  // Staleness filter: skip creates for stale timed events (incremental sync only)
  it('skips create for a timed event whose end time is more than 24 hours in the past', async () => {
    // End time is 25 hours ago
    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    const staleEvent = makeEvent({
      id: 'stale-1',
      start: { dateTime: pastStart },
      end: { dateTime: pastEnd },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  // Staleness filter: non-UTC positive offset — string comparison would falsely pass
  it('skips create for a timed event with a positive UTC offset that is actually in the past', async () => {
    // Construct an ISO string that is 25 hours in the past expressed with +14:00 offset.
    const pastUtcMs = Date.now() - 25 * 60 * 60 * 1000;
    // Express the same instant with +14:00 offset: add 14h to UTC time, then append "+14:00"
    const localMs = pastUtcMs + 14 * 60 * 60 * 1000;
    const localDate = new Date(localMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    const offsetDateStr
      = `${String(localDate.getUTCFullYear())}-${pad(localDate.getUTCMonth() + 1)}-${pad(localDate.getUTCDate())}`
        + `T${pad(localDate.getUTCHours())}:${pad(localDate.getUTCMinutes())}:${pad(localDate.getUTCSeconds())}+14:00`;

    const staleEvent = makeEvent({
      id: 'stale-offset-1',
      start: { dateTime: offsetDateStr },
      end: { dateTime: offsetDateStr },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  // Staleness filter: skip creates for stale all-day events (end date is yesterday or earlier)
  it('skips create for an all-day event whose end date is in the past', async () => {
    // All-day event end date is yesterday (exclusive end: YYYY-MM-DD)
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const dayBefore = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const toDate = (d: Date) => d.toISOString().slice(0, 10);

    const staleAllDayEvent = makeEvent({
      id: 'stale-allday-1',
      start: { date: toDate(dayBefore) },
      end: { date: toDate(yesterday) },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleAllDayEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  // Staleness filter: does NOT skip creates for events that ended within 24 hours
  it('does not skip create for a timed event that ended less than 24 hours ago', async () => {
    const recentEnd = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();
    const recentStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentEvent = makeEvent({
      id: 'recent-1',
      start: { dateTime: recentStart },
      end: { dateTime: recentEnd },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [recentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalled();
  });

  // Staleness filter: skip updates for stale events
  it('skips update for a timed event whose end time is more than 24 hours in the past', async () => {
    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    // Pre-create an EventLink with different times so it would normally trigger an update
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'stale-update-1',
      destinationEventId: 'dst-stale-1',
      sourceStart: new Date(Date.now() - 27 * 60 * 60 * 1000).toISOString(),
      sourceEnd: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      sourceStatus: 'confirmed',
    });

    const staleEvent = makeEvent({
      id: 'stale-update-1',
      start: { dateTime: pastStart },
      end: { dateTime: pastEnd },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.updated).toBe(0);
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
  });

  // Staleness filter: deletes are always processed regardless of event age
  it('deletes busy block for a cancelled event even when end time is more than 24 hours in the past', async () => {
    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'stale-delete-1',
      destinationEventId: 'dst-stale-del-1',
      sourceStart: pastStart,
      sourceEnd: pastEnd,
      sourceStatus: 'confirmed',
    });

    const staleCancelledEvent = makeEvent({
      id: 'stale-delete-1',
      start: { dateTime: pastStart },
      end: { dateTime: pastEnd },
      status: 'cancelled',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleCancelledEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-stale-del-1',
    });

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'stale-delete-1', 'forward');
    expect(link).toBeUndefined();
  });

  // Staleness filter: delete for cancelled stale event with no EventLink is a no-op
  it('is a no-op when a stale cancelled event has no EventLink', async () => {
    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    const staleCancelledEvent = makeEvent({
      id: 'stale-no-link-1',
      start: { dateTime: pastStart },
      end: { dateTime: pastEnd },
      status: 'cancelled',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleCancelledEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(0);
    expect(result.skipped).toBe(1);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });

  // Optimization: no API call when nothing changed
  it('makes no API call when event times and status are unchanged', async () => {
    // Pre-create an EventLink with the same times
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'event-1',
      destinationEventId: 'dst-event-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    // Same event, same times, same status
    const unchangedEvent = makeEvent({ id: 'event-1' });

    mockProvider.listEvents.mockResolvedValue({
      events: [unchangedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });
});
