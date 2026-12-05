import { beforeEach, describe, expect, it } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('runSyncMapping — recurring events', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  // Scenario 1: New parent -> instances expanded and busy blocks created
  it('expands recurring parent into individual instance busy blocks', async () => {
    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    // listInstances returns 4 weekly instances (all in the far future)
    const instances = [
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991208T100000Z',
        start: { dateTime: '2099-12-08T10:00:00Z' },
        end: { dateTime: '2099-12-08T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991215T100000Z',
        start: { dateTime: '2099-12-15T10:00:00Z' },
        end: { dateTime: '2099-12-15T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991222T100000Z',
        start: { dateTime: '2099-12-22T10:00:00Z' },
        end: { dateTime: '2099-12-22T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
    ];

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-instance-${String(callCount)}`;
    });

    mockProvider.listInstances.mockResolvedValue(instances);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(4);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(0);

    // Verify listInstances was called with the parent event ID
    expect(mockProvider.listInstances).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarId: 'src-cal-external',
        recurringEventId: 'recurring-parent-1',
      }),
    );

    // Verify each instance has an EventLink
    for (const instance of instances) {
      const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, instance.id, 'forward');
      expect(link).toBeDefined();
    }

    // Verify createBusyBlock was called 4 times (one per instance)
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(4);
  });

  // Scenario 2: Modified instance -> update only that instance
  it('updates only the modified instance busy block', async () => {
    // Pre-create EventLinks for 3 existing instances
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991201T100000Z',
      destinationEventId: 'dst-inst-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991208T100000Z',
      destinationEventId: 'dst-inst-2',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991215T100000Z',
      destinationEventId: 'dst-inst-3',
      sourceStart: '2099-12-15T10:00:00Z',
      sourceEnd: '2099-12-15T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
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

    // Instance 2 moved to 14:00
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991208T100000Z',
        start: { dateTime: '2099-12-08T14:00:00Z' },
        end: { dateTime: '2099-12-08T15:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991215T100000Z',
        start: { dateTime: '2099-12-15T10:00:00Z' },
        end: { dateTime: '2099-12-15T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.updated).toBe(1);
    // 2 skips from reconcileInstances -> handleUpdateEvent: instances 1 and 3 have unchanged times/status
    expect(result.skipped).toBe(2);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);

    // Only instance 2 should have been updated
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledTimes(1);
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-2',
      start: { dateTime: '2099-12-08T14:00:00Z' },
      end: { dateTime: '2099-12-08T15:00:00Z' },
      currentIsAllDay: false,
    });

    // Verify the updated link
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991208T100000Z', 'forward');
    expect(link!.sourceStart).toBe('2099-12-08T14:00:00Z');
    expect(link!.sourceEnd).toBe('2099-12-08T15:00:00Z');
  });

  // Scenario 3: Cancelled single instance -> delete only that instance
  it('deletes only the cancelled instance busy block', async () => {
    // Pre-create EventLinks for 3 existing instances
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991201T100000Z',
      destinationEventId: 'dst-inst-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991208T100000Z',
      destinationEventId: 'dst-inst-2',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991215T100000Z',
      destinationEventId: 'dst-inst-3',
      sourceStart: '2099-12-15T10:00:00Z',
      sourceEnd: '2099-12-15T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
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

    // Instance 2 is no longer in the API result (cancelled)
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991215T100000Z',
        start: { dateTime: '2099-12-15T10:00:00Z' },
        end: { dateTime: '2099-12-15T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.deleted).toBe(1);
    // 2 skips from reconcileInstances -> handleUpdateEvent: instances 1 and 3 have unchanged times/status
    expect(result.skipped).toBe(2);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);

    // Only instance 2 should have been deleted
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(1);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-2',
    });

    // EventLink for instance 2 should be gone
    const deletedLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991208T100000Z', 'forward');
    expect(deletedLink).toBeUndefined();

    // Other links should still exist
    const link1 = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991201T100000Z', 'forward');
    expect(link1).toBeDefined();
    const link3 = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991215T100000Z', 'forward');
    expect(link3).toBeDefined();
  });

  // Scenario 4: RRULE change -> reconcile (old instances removed, new instances created)
  it('reconciles when recurrence rule changes: removes old instances, creates new ones', async () => {
    // Pre-create EventLinks for old instances (Mon/Wed/Fri)
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991201T100000Z',
      destinationEventId: 'dst-inst-mon',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991203T100000Z',
      destinationEventId: 'dst-inst-wed',
      sourceStart: '2099-12-03T10:00:00Z',
      sourceEnd: '2099-12-03T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991205T100000Z',
      destinationEventId: 'dst-inst-fri',
      sourceStart: '2099-12-05T10:00:00Z',
      sourceEnd: '2099-12-05T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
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

    // RRULE changed to Tue/Thu — old Mon/Wed/Fri gone, new Tue/Thu appear
    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-new-${String(callCount)}`;
    });

    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_20991202T100000Z',
        start: { dateTime: '2099-12-02T10:00:00Z' },
        end: { dateTime: '2099-12-02T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991204T100000Z',
        start: { dateTime: '2099-12-04T10:00:00Z' },
        end: { dateTime: '2099-12-04T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // 2 new instances created, 3 old instances deleted
    expect(result.created).toBe(2);
    expect(result.deleted).toBe(3);

    // New instances should have EventLinks
    const tuLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991202T100000Z', 'forward');
    expect(tuLink).toBeDefined();
    const thLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991204T100000Z', 'forward');
    expect(thLink).toBeDefined();

    // Old instances should be gone
    const monLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991201T100000Z', 'forward');
    expect(monLink).toBeUndefined();
    const wedLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991203T100000Z', 'forward');
    expect(wedLink).toBeUndefined();
    const friLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991205T100000Z', 'forward');
    expect(friLink).toBeUndefined();
  });

  // Scenario 5: Parent deleted -> all instance busy blocks deleted
  it('deletes all instance busy blocks when parent recurring event is deleted', async () => {
    // Pre-create EventLinks for 3 instances
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991201T100000Z',
      destinationEventId: 'dst-inst-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991208T100000Z',
      destinationEventId: 'dst-inst-2',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_20991215T100000Z',
      destinationEventId: 'dst-inst-3',
      sourceStart: '2099-12-15T10:00:00Z',
      sourceEnd: '2099-12-15T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });

    const deletedParent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
      status: 'cancelled',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [deletedParent],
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

    expect(result.deleted).toBe(3);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);

    // listInstances should NOT have been called (parent is deleted)
    expect(mockProvider.listInstances).not.toHaveBeenCalled();

    // All 3 busy blocks should have been deleted
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(3);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-1',
    });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-2',
    });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-3',
    });

    // All EventLinks should be gone
    const links = await repo.getEventLinksByRecurringEventId(mapping.id, 'recurring-parent-1');
    expect(links).toHaveLength(0);
  });

  // Edge case: cancelled instances in API result are filtered out
  it('filters out cancelled instances returned by listInstances', async () => {
    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991208T100000Z',
        start: { dateTime: '2099-12-08T10:00:00Z' },
        end: { dateTime: '2099-12-08T11:00:00Z' },
        status: 'cancelled',
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    mockProvider.createBusyBlock.mockResolvedValue('dst-inst-1');

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Only the non-cancelled instance should get a busy block
    expect(result.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  // Microsoft fix: occurrence IDs have no prefix relationship to the series master ID
  // Initial sync must store recurringEventId on event links so that delta sync can
  // find them via exact match instead of LIKE prefix.
  it('reconciles Microsoft recurring instances whose IDs share no prefix with the master ID', async () => {
    // Simulate initial sync: Microsoft occurrence IDs are opaque GUIDs unrelated to master ID.
    // processInitialSyncEvents stores recurringEventId on each event link.
    const masterEventId = 'AAMkADmaster000==';
    const occurrenceId1 = 'AAMkADocc111=='; // no prefix match with masterEventId
    const occurrenceId2 = 'AAMkADocc222=='; // no prefix match with masterEventId
    const occurrenceId3 = 'AAMkADocc333=='; // no prefix match with masterEventId

    // Simulate what processInitialSyncEvents does: create event links with recurringEventId set
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: occurrenceId1,
      destinationEventId: 'dst-occ-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: masterEventId,
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: occurrenceId2,
      destinationEventId: 'dst-occ-2',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: masterEventId,
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: occurrenceId3,
      destinationEventId: 'dst-occ-3',
      sourceStart: '2099-12-15T10:00:00Z',
      sourceEnd: '2099-12-15T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: masterEventId,
    });

    // Delta sync: seriesMaster event arrives
    const parentEvent = makeEvent({
      id: masterEventId,
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    // Occurrence 2 moved to 14:00; occurrence 1 and 3 unchanged
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: occurrenceId1,
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: masterEventId,
      }),
      makeEvent({
        id: occurrenceId2,
        start: { dateTime: '2099-12-08T14:00:00Z' },
        end: { dateTime: '2099-12-08T15:00:00Z' },
        recurringEventId: masterEventId,
      }),
      makeEvent({
        id: occurrenceId3,
        start: { dateTime: '2099-12-15T10:00:00Z' },
        end: { dateTime: '2099-12-15T11:00:00Z' },
        recurringEventId: masterEventId,
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Should update only occurrence 2; no duplicates created
    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(2);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);

    // Only occurrence 2 should have been updated
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledTimes(1);
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-occ-2',
      start: { dateTime: '2099-12-08T14:00:00Z' },
      end: { dateTime: '2099-12-08T15:00:00Z' },
      currentIsAllDay: false,
    });

    // No duplicate busy blocks created (createBusyBlock never called)
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  // Edge case: transparent instances in API result are filtered out
  it('filters out transparent instances when sync_free_events is false', async () => {
    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        transparency: 'opaque',
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991208T100000Z',
        start: { dateTime: '2099-12-08T10:00:00Z' },
        end: { dateTime: '2099-12-08T11:00:00Z' },
        transparency: 'transparent',
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    mockProvider.createBusyBlock.mockResolvedValue('dst-inst-1');

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: false }),
    );

    // Only the opaque instance should get a busy block
    expect(result.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  // Staleness filter: stale recurring instances are skipped for creates and updates
  it('skips create for a stale recurring instance (end time more than 24h in the past)', async () => {
    const parentEvent = makeEvent({
      id: 'recurring-parent-1',
      isRecurringParent: true,
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    // One stale instance and one future instance
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_stale',
        start: { dateTime: pastStart },
        end: { dateTime: pastEnd },
        recurringEventId: 'recurring-parent-1',
      }),
      makeEvent({
        id: 'recurring-parent-1_20991201T100000Z',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    mockProvider.createBusyBlock.mockResolvedValue('dst-inst-future');

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Only the future instance should be created; the stale one is skipped
    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ calendarId: 'dst-cal-external' }),
    );

    // Only the future instance has an EventLink
    const staleLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_stale', 'forward');
    expect(staleLink).toBeUndefined();
    const futureLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-parent-1_20991201T100000Z', 'forward');
    expect(futureLink).toBeDefined();
  });

  // Staleness filter: stale recurring instance update is skipped, but delete is unconditional
  it('skips update for a stale recurring instance but still deletes one that disappeared', async () => {
    const pastEnd = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    // Pre-create EventLinks: one stale instance and one that will disappear from API
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_stale',
      destinationEventId: 'dst-inst-stale',
      sourceStart: new Date(Date.now() - 27 * 60 * 60 * 1000).toISOString(),
      sourceEnd: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'recurring-parent-1_gone',
      destinationEventId: 'dst-inst-gone',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: 'recurring-parent-1',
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

    // API returns the stale instance with changed times (would trigger update), but not the gone one
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'recurring-parent-1_stale',
        start: { dateTime: pastStart },
        end: { dateTime: pastEnd },
        recurringEventId: 'recurring-parent-1',
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Stale update is skipped, gone instance is deleted unconditionally
    expect(result.skipped).toBe(1);
    expect(result.deleted).toBe(1);
    expect(result.updated).toBe(0);
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: 'dst-cal-external',
      eventId: 'dst-inst-gone',
    });
  });

  // Regression: managed instances with a backing EventLink must NOT be deleted
  // by reconcileInstances treating them as orphans.
  it('Calcloak-managed instances with a source EventLink are not deleted by reconcileInstances', async () => {
    // Pre-create EventLinks for two instances, proving Calcloak created them.
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'parent-1_inst-A',
      destinationEventId: 'dst-inst-a',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'forward',
      recurringEventId: 'parent-1',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'parent-1_inst-B',
      destinationEventId: 'dst-inst-b',
      sourceStart: '2099-12-08T10:00:00Z',
      sourceEnd: '2099-12-08T11:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'forward',
      recurringEventId: 'parent-1',
    });

    // The parent event arrives in incremental sync.
    const parentEvent = makeEvent({
      id: 'parent-1',
      isRecurringParent: true,
    });
    mockProvider.listEvents.mockResolvedValue({
      events: [parentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    // listInstances returns the two instances — both tagged as managed (Calcloak created them).
    // Because they have source EventLinks, processRecurringParent must exclude them from
    // activeInstances AND from existingLinks passed to reconcileInstances.
    mockProvider.listInstances.mockResolvedValue([
      makeEvent({
        id: 'parent-1_inst-A',
        isCalcloakManaged: true,
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        recurringEventId: 'parent-1',
      }),
      makeEvent({
        id: 'parent-1_inst-B',
        isCalcloakManaged: true,
        start: { dateTime: '2099-12-08T10:00:00Z' },
        end: { dateTime: '2099-12-08T11:00:00Z' },
        recurringEventId: 'parent-1',
      }),
    ]);

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // reconcileInstances must NOT delete the managed instances' busy blocks.
    // Without the fix, it would call deleteBusyBlock twice.
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);

    // EventLinks must still exist — not cleaned up.
    const links = await repo.getEventLinksByMappingId(mapping.id);
    expect(links.some(l => l.sourceEventId === 'parent-1_inst-A')).toBe(true);
    expect(links.some(l => l.sourceEventId === 'parent-1_inst-B')).toBe(true);
  });
});
