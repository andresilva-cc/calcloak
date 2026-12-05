import { beforeEach, describe, expect, it } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { syncMappingCreatePass } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('syncMappingCreatePass — loop prevention', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('skips events with isCalcloakManaged = true when an EventLink proves ownership', async () => {
    // Pre-create a destination link proving Calcloak created this event.
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'some-source',
      destinationEventId: 'managed-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    const managedEvent = makeEvent({ id: 'managed-1', isCalcloakManaged: true });

    mockProvider.listEvents.mockResolvedValue({
      events: [managedEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      'pending-migration',
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('increments skipped count for each managed event with a backing EventLink', async () => {
    // Pre-create destination links proving Calcloak created these events.
    for (const destId of ['managed-1', 'managed-2']) {
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: `src-for-${destId}`,
        destinationEventId: destId,
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
    }

    const events = [
      makeEvent({ id: 'managed-1', isCalcloakManaged: true }),
      makeEvent({ id: 'managed-2', isCalcloakManaged: true }),
      makeEvent({ id: 'normal-1', isCalcloakManaged: false }),
    ];

    mockProvider.listEvents.mockResolvedValue({
      events,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      'pending-migration',
    );

    expect(result.skipped).toBe(2);
    expect(result.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  it('creates busy block for a normal confirmed opaque event', async () => {
    const normalEvent = makeEvent({ id: 'normal-1' });

    mockProvider.listEvents.mockResolvedValue({
      events: [normalEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(expect.objectContaining({
      calendarId: 'dst-cal-external',
      start: { dateTime: '2099-12-01T10:00:00Z' },
      end: { dateTime: '2099-12-01T11:00:00Z' },
      sourceEventId: 'normal-1',
    }));

    // Verify EventLink was created
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'normal-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('mock-destination-event-id');
    expect(link!.sourceStart).toBe('2099-12-01T10:00:00Z');
    expect(link!.sourceEnd).toBe('2099-12-01T11:00:00Z');
    expect(link!.sourceStatus).toBe('confirmed');
  });

  it('skips cancelled events', async () => {
    const cancelledEvent = makeEvent({ id: 'cancelled-1', status: 'cancelled' });

    mockProvider.listEvents.mockResolvedValue({
      events: [cancelledEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('processes recurring parent events via listInstances instead of skipping', async () => {
    const recurringParent = makeEvent({ id: 'recurring-1', isRecurringParent: true });

    mockProvider.listEvents.mockResolvedValue({
      events: [recurringParent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.listInstances).toHaveBeenCalledWith(
      expect.objectContaining({ recurringEventId: 'recurring-1' }),
    );
  });

  it('skips events that already have an EventLink (update path)', async () => {
    // Pre-create an EventLink
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'existing-1',
      destinationEventId: 'dst-existing-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    const existingEvent = makeEvent({ id: 'existing-1' });

    mockProvider.listEvents.mockResolvedValue({
      events: [existingEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('updates syncToken on source calendar after successful sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'updated-sync-token',
      nextPageToken: null,
    });

    await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('updated-sync-token');
  });

  it('updates lastSyncedAt on source calendar after successful sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.lastSyncedAt).not.toBeNull();
  });

  it('handles pagination across multiple pages', async () => {
    mockProvider.listEvents
      .mockResolvedValueOnce({
        events: [makeEvent({ id: 'page1-event' })],
        nextSyncToken: null,
        nextPageToken: 'page2',
      })
      .mockResolvedValueOnce({
        events: [makeEvent({ id: 'page2-event' })],
        nextSyncToken: 'final-token',
        nextPageToken: null,
      });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(2);
    expect(mockProvider.listEvents).toHaveBeenCalledTimes(2);

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('final-token');
  });
});
