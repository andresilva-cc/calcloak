import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runInitialSync, runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('runInitialSync / runSyncMapping — initial sync strategy', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    vi.useFakeTimers();
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    // Create mapping then clear syncToken to simulate a fresh (never-synced) calendar
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSourceCal = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSourceCal };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes to initial sync when calendar has no syncToken', async () => {
    expect(mapping.sourceCalendar.syncToken).toBeNull();

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'initial-token',
      nextPageToken: null,
    });

    await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Should have called listEvents without a syncToken (initial path)
    expect(mockProvider.listEvents).toHaveBeenCalledTimes(1);
    const callArgs = mockProvider.listEvents.mock.calls[0]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    expect(callArgs.calendarId).toBe('src-cal-external');
    expect(callArgs.singleEvents).toBe(true);
    expect(callArgs.timeMin).toBeDefined();
    expect(callArgs.timeMax).toBeDefined();
    expect(callArgs.syncToken).toBeUndefined();
  });

  it('stores the nextSyncToken after initial sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'initial-token-123',
      nextPageToken: null,
    });

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      makeDefaultConfig(),
      new Date(),
    );

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('initial-token-123');
  });

  it('updates lastSyncedAt after initial sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      makeDefaultConfig(),
      new Date(),
    );

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.lastSyncedAt).not.toBeNull();
  });

  it('creates busy blocks for confirmed opaque events in the window', async () => {
    const event1 = makeEvent({ id: 'evt-1' });
    const event2 = makeEvent({ id: 'evt-2', start: { dateTime: '2026-03-10T14:00:00Z' }, end: { dateTime: '2026-03-10T15:00:00Z' } });

    mockProvider.listEvents.mockResolvedValue({
      events: [event1, event2],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      new Date(),
    );

    expect(result.created).toBe(2);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(2);

    const link1 = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'evt-1', 'forward');
    expect(link1).toBeDefined();
    const link2 = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'evt-2', 'forward');
    expect(link2).toBeDefined();
  });

  it('skips Calcloak-managed events during initial sync when an EventLink proves ownership', async () => {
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
      makeDefaultConfig(),
      new Date(),
      'forward',
      undefined,
      'pending-migration',
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('skips cancelled events during initial sync', async () => {
    const cancelledEvent = makeEvent({ id: 'cancelled-1', status: 'cancelled' });

    mockProvider.listEvents.mockResolvedValue({
      events: [cancelledEvent],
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
      makeDefaultConfig(),
      new Date(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('skips transparent events during initial sync when sync_free_events is false', async () => {
    const transparentEvent = makeEvent({ id: 'free-1', transparency: 'transparent' });

    mockProvider.listEvents.mockResolvedValue({
      events: [transparentEvent],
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
      makeDefaultConfig({ sync_free_events: false }),
      new Date(),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('creates busy blocks for transparent events when sync_free_events is true', async () => {
    const transparentEvent = makeEvent({ id: 'free-1', transparency: 'transparent' });

    mockProvider.listEvents.mockResolvedValue({
      events: [transparentEvent],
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
      makeDefaultConfig({ sync_free_events: true }),
      new Date(),
    );

    expect(result.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  it('handles pagination during initial sync', async () => {
    mockProvider.listEvents
      .mockResolvedValueOnce({
        events: [makeEvent({ id: 'page1-event' })],
        nextSyncToken: null,
        nextPageToken: 'page2-token',
      })
      .mockResolvedValueOnce({
        events: [makeEvent({ id: 'page2-event' })],
        nextSyncToken: 'final-sync-token',
        nextPageToken: null,
      });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      new Date(),
    );

    expect(result.created).toBe(2);
    expect(mockProvider.listEvents).toHaveBeenCalledTimes(2);
    // Stores the token from the final page
    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('final-sync-token');
  });

  it('uses singleEvents=true during initial sync (no parent recurring events)', async () => {
    // With singleEvents=true, all events are instances — no isRecurringParent events
    // The initial sync never calls listInstances
    const instance = makeEvent({
      id: 'recurring-inst-1',
      isRecurringParent: false,
      recurringEventId: 'parent-1',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [instance],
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
      makeDefaultConfig(),
      new Date(),
    );

    expect(result.created).toBe(1);
    expect(mockProvider.listInstances).not.toHaveBeenCalled();

    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'recurring-inst-1', 'forward');
    expect(link).toBeDefined();
  });

  it('skips events that already have an EventLink on restart (crash-recovery)', async () => {
    const event1 = makeEvent({ id: 'evt-crash-1' });
    const event2 = makeEvent({ id: 'evt-crash-2' });

    mockProvider.listEvents.mockResolvedValue({
      events: [event1, event2],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    // Simulate a previous partial run: only event1 was processed before the crash
    const result1 = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result1,
      makeDefaultConfig(),
      new Date(),
    );
    expect(result1.created).toBe(2);

    // Reset mocks and counters — simulate a restart with the same events returned again
    mockProvider.listEvents.mockResolvedValue({
      events: [event1, event2],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockClear();
    // Q1: on the second run, listManagedEvents must return the existing busy blocks so
    // drift-detection finds them present+clean and skips (not restores) the links.
    mockProvider.listManagedEvents.mockResolvedValue([
      makeEvent({
        id: 'dst-1',
        summary: 'Busy',
        transparency: 'opaque',
        isCalcloakManaged: true,
        sourceEventId: 'evt-crash-1',
        description: null,
        location: null,
        hasAttendees: false,
        hasConferencing: false,
        colorId: null,
        hasCustomReminders: false,
        msCategories: [],
      }),
      makeEvent({
        id: 'dst-2',
        summary: 'Busy',
        transparency: 'opaque',
        isCalcloakManaged: true,
        sourceEventId: 'evt-crash-2',
        description: null,
        location: null,
        hasAttendees: false,
        hasConferencing: false,
        colorId: null,
        hasCustomReminders: false,
        msCategories: [],
      }),
    ]);

    // Clear the syncToken to force a full re-run (crash before token was stored)
    await repo.updateCalendarSyncToken(mapping.sourceCalendar.id, null);

    const result2 = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result2,
      makeDefaultConfig(),
      new Date(),
    );

    // Both events already have EventLinks and managed blocks are present + clean — skip
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result2.skipped).toBe(2);
    expect(result2.created).toBe(0);
    expect(result2.errors).toBe(0);
  });

  it('subsequent sync cycles use the incremental path after initial sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'stored-token',
      nextPageToken: null,
    });

    // Run initial sync — this sets the syncToken
    await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    const updatedCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(updatedCal!.syncToken).toBe('stored-token');

    // Rebuild mapping with updated syncToken for next cycle
    const updatedMapping: SyncMappingWithCalendars = {
      ...mapping,
      sourceCalendar: updatedCal!,
    };

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'incremental-token',
      nextPageToken: null,
    });

    // Second call should use incremental path (syncToken present)
    await runSyncMapping(
      updatedMapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // The incremental call should pass syncToken
    const allCalls = mockProvider.listEvents.mock.calls;
    const lastCallArgs = allCalls[allCalls.length - 1]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    expect(lastCallArgs.syncToken).toBe('stored-token');
    expect(lastCallArgs.singleEvents).toBeUndefined();
  });
});

describe('processInitialSyncEvents — reconnect deduplication', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    vi.useFakeTimers();
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSourceCal = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSourceCal };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses existing managed block when sourceEventId matches (no duplicate creation)', async () => {
    const srcEvent = makeEvent({ id: 'src-evt-1' });

    // Source calendar returns the event
    mockProvider.listEvents.mockResolvedValue({
      events: [srcEvent],
      nextSyncToken: 'token-after-initial',
      nextPageToken: null,
    });

    // Destination calendar already has a managed block from a previous mapping
    const existingManagedBlock = makeEvent({
      id: 'existing-block-id',
      isCalcloakManaged: true,
      sourceEventId: 'src-evt-1',
    });
    mockProvider.listManagedEvents.mockResolvedValue([existingManagedBlock]);

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      new Date(),
    );

    // Should NOT have called createBusyBlock — reused the existing block
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    // Should have created an EventLink pointing to the existing block
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-evt-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('existing-block-id');
    // reused counter incremented; created stays 0 (no new API call)
    expect(result.reused).toBe(1);
    expect(result.created).toBe(0);
  });

  it('creates a new block when no existing managed block matches the sourceEventId', async () => {
    const srcEvent = makeEvent({ id: 'src-evt-2' });

    mockProvider.listEvents.mockResolvedValue({
      events: [srcEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    // Destination has a managed block, but with a DIFFERENT sourceEventId
    const unrelatedBlock = makeEvent({
      id: 'unrelated-block-id',
      isCalcloakManaged: true,
      sourceEventId: 'different-src-event',
    });
    mockProvider.listManagedEvents.mockResolvedValue([unrelatedBlock]);
    mockProvider.createBusyBlock.mockResolvedValue('new-dst-evt-id');

    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      new Date(),
    );

    // Should have created a new block
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-evt-2', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('new-dst-evt-id');
  });

  it('calls listManagedEvents on destination during initial sync', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      makeDefaultConfig(),
      new Date(),
    );

    expect(mockProvider.listManagedEvents).toHaveBeenCalledOnce();
    const callArg = (mockProvider.listManagedEvents.mock.calls as unknown as Array<[{ calendarId: string }]>)[0]?.[0];
    expect(callArg?.calendarId).toBe('dst-cal-external');
  });

  it('does NOT call listManagedEvents during incremental sync (syncToken present)', async () => {
    // Give the mapping a sync token so it takes the incremental path
    const mappingWithToken = await createTestMapping(repo, { sourceSyncToken: 'existing-token' });

    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    await runSyncMapping(
      mappingWithToken,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(mockProvider.listManagedEvents).not.toHaveBeenCalled();
  });

  it('passes sourceEventId to createBusyBlock for new events (so future reconnects can dedup)', async () => {
    const srcEvent = makeEvent({ id: 'src-evt-new' });

    mockProvider.listEvents.mockResolvedValue({
      events: [srcEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([]);
    mockProvider.createBusyBlock.mockResolvedValue('new-dst-id');

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      makeDefaultConfig(),
      new Date(),
    );

    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
    const createArg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ sourceEventId?: string }]>)[0]?.[0];
    expect(createArg?.sourceEventId).toBe('src-evt-new');
  });
});
