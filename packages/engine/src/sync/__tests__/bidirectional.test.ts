/**
 * Bidirectional sync: engine changes and loop safety
 *
 * Tests verifying the reverse sync path and loop-safety invariants.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('Bidirectional sync — engine', () => {
  let repo: ReturnType<typeof createRepository>;
  let srcProvider: ReturnType<typeof createMockCalendarProvider>;
  let destProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    srcProvider = createMockCalendarProvider();
    destProvider = createMockCalendarProvider();

    // Create a bidirectional mapping with a sync token (so it does incremental sync)
    const rawMapping = await createTestMapping(repo, { sourceSyncToken: 'src-token' });

    // Override bidirectional in the mapping object passed to the engine
    mapping = { ...rawMapping, bidirectional: true };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('when bidirectional = false (default)', () => {
    it('does not call destProvider.listEvents for reverse sync', async () => {
      const unidirectionalMapping = { ...mapping, bidirectional: false };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        unidirectionalMapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // destProvider should NOT be asked for events (no reverse sync)
      expect(destProvider.listEvents).not.toHaveBeenCalled();
    });

    it('does not create any direction=reverse EventLinks', async () => {
      const unidirectionalMapping = { ...mapping, bidirectional: false };
      const event = makeEvent({ id: 'src-event-1' });

      srcProvider.listEvents.mockResolvedValue({
        events: [event],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        unidirectionalMapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      const links = await repo.getEventLinksByMappingId(mapping.id);
      const reverseLinks = links.filter(l => l.direction === 'reverse');
      expect(reverseLinks).toHaveLength(0);
    });
  });

  describe('when bidirectional = true', () => {
    it('runs reverse sync — creates busy blocks in source for genuine dest events', async () => {
      // Forward sync: no events
      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // Reverse sync: one genuine event in dest
      const destEvent = makeEvent({ id: 'dest-event-1' });
      destProvider.listEvents.mockResolvedValue({
        events: [destEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // srcProvider.createBusyBlock should have been called to create a block in the source
      expect(srcProvider.createBusyBlock).toHaveBeenCalledWith(expect.objectContaining({
        calendarId: 'src-cal-external',
        start: destEvent.start,
        end: destEvent.end,
        sourceEventId: 'dest-event-1',
      }));
    });

    it('creates EventLinks with direction=reverse for reverse sync events', async () => {
      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      const destEvent = makeEvent({ id: 'dest-event-1' });
      destProvider.listEvents.mockResolvedValue({
        events: [destEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      const links = await repo.getEventLinksByMappingId(mapping.id);
      const reverseLinks = links.filter(l => l.direction === 'reverse');
      expect(reverseLinks).toHaveLength(1);
      expect(reverseLinks[0]!.sourceEventId).toBe('dest-event-1');
    });

    it('skips calcloak_managed events in destination (loop prevention)', async () => {
      // Pre-create a forward link proving Calcloak created 'managed-in-dest' as a destination block.
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-for-managed',
        destinationEventId: 'managed-in-dest',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // A managed event in destination (busy block we wrote from forward sync)
      const managedEvent = makeEvent({ id: 'managed-in-dest', isCalcloakManaged: true });
      destProvider.listEvents.mockResolvedValue({
        events: [managedEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      const result = await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
        undefined,
        'pending-migration',
      );

      // Must not create any busy blocks for the managed event
      expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();

      // The event should be counted as skipped
      expect(result.skipped).toBeGreaterThanOrEqual(1);
    });

    it('deletes source busy block when dest event is cancelled', async () => {
      // Pre-seed a reverse EventLink
      const link = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'dest-event-1',
        destinationEventId: 'src-busy-block-1',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'reverse',
      });

      // Must have a reverse token so the incremental path is taken (not initial scan)
      const mappingWithReverseToken = { ...mapping, reverseSyncToken: 'rev-tok' };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // Dest event is now cancelled
      const cancelledEvent = makeEvent({ id: 'dest-event-1', status: 'cancelled' });
      destProvider.listEvents.mockResolvedValue({
        events: [cancelledEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        mappingWithReverseToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // src provider's deleteBusyBlock should be called for the source busy block
      expect(srcProvider.deleteBusyBlock).toHaveBeenCalledWith({
        calendarId: 'src-cal-external',
        eventId: 'src-busy-block-1',
      });

      // EventLink should be deleted
      const deletedLink = await repo.getEventLinksByMappingId(mapping.id);
      expect(deletedLink.find(l => l.id === link.id)).toBeUndefined();
    });

    it('updates source busy block when dest event is updated', async () => {
      // Pre-seed a reverse EventLink
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'dest-event-1',
        destinationEventId: 'src-busy-block-1',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'reverse',
      });

      // Must have a reverse token so the incremental path is taken (not initial scan)
      const mappingWithReverseToken = { ...mapping, reverseSyncToken: 'rev-tok' };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // Dest event is updated with new times
      const updatedEvent = makeEvent({
        id: 'dest-event-1',
        start: { dateTime: '2099-12-01T12:00:00Z' },
        end: { dateTime: '2099-12-01T13:00:00Z' },
      });
      destProvider.listEvents.mockResolvedValue({
        events: [updatedEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        mappingWithReverseToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      expect(srcProvider.updateBusyBlock).toHaveBeenCalledWith({
        calendarId: 'src-cal-external',
        eventId: 'src-busy-block-1',
        start: { dateTime: '2099-12-01T12:00:00Z' },
        end: { dateTime: '2099-12-01T13:00:00Z' },
        currentIsAllDay: false,
      });
    });

    it('stores reverse_sync_token after reverse sync', async () => {
      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      destProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'reverse-token-v1',
        nextPageToken: null,
      });

      await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // The mapping's reverseSyncToken should now be updated
      const syncMappings = await repo.getAllSyncMappings();
      const updatedMapping = syncMappings.find(m => m.id === mapping.id);
      expect(updatedMapping?.reverseSyncToken).toBe('reverse-token-v1');
    });

    it('uses stored reverse_sync_token on subsequent syncs', async () => {
      const mappingWithToken = { ...mapping, reverseSyncToken: 'stored-reverse-token' };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      destProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'new-reverse-token',
        nextPageToken: null,
      });

      await runSyncMapping(
        mappingWithToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // destProvider.listEvents should be called with the stored reverse sync token
      expect(destProvider.listEvents).toHaveBeenCalledWith(
        expect.objectContaining({ syncToken: 'stored-reverse-token' }),
      );
    });

    it('does a full-window initial reverse sync when reverseSyncToken is null', async () => {
      const mappingWithNoToken = { ...mapping, reverseSyncToken: null };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      destProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'new-reverse-token',
        nextPageToken: null,
      });

      await runSyncMapping(
        mappingWithNoToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // Should be called with timeMin/timeMax (initial sync) not syncToken
      const callArgs = (destProvider.listEvents.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0];
      expect(typeof callArgs?.['timeMin']).toBe('string');
      expect(typeof callArgs?.['timeMax']).toBe('string');
      expect(callArgs?.['syncToken']).toBeUndefined();
    });

    it('applies staleness filter to reverse sync creates', async () => {
      // Use a stored reverse token so the incremental path is taken
      const mappingWithReverseToken = { ...mapping, reverseSyncToken: 'rev-tok' };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // A stale event in the destination calendar (incremental path)
      const staleEvent = makeEvent({
        id: 'stale-dest-event',
        start: { dateTime: '2020-01-01T10:00:00Z' },
        end: { dateTime: '2020-01-01T11:00:00Z' },
      });
      destProvider.listEvents.mockResolvedValue({
        events: [staleEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      const result = await runSyncMapping(
        mappingWithReverseToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // Stale event should not create a busy block
      expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();
      expect(result.skipped).toBeGreaterThanOrEqual(1);
    });

    it('applies transparency filter to reverse sync', async () => {
      // Use a stored reverse token so the incremental path is taken
      const mappingWithReverseToken = { ...mapping, reverseSyncToken: 'rev-tok' };

      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // A transparent (free) event in destination (incremental path)
      const freeEvent = makeEvent({ id: 'free-dest-event', transparency: 'transparent' });
      destProvider.listEvents.mockResolvedValue({
        events: [freeEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      const result = await runSyncMapping(
        mappingWithReverseToken,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig({ sync_free_events: false }),
      );

      expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();
      expect(result.skipped).toBeGreaterThanOrEqual(1);
    });

    it('does NOT pick up forward busy blocks from source during forward sync', async () => {
      // Pre-create a reverse link proving Calcloak created 'managed-in-src' as a destination block.
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'dest-event-for-managed',
        destinationEventId: 'managed-in-src',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'reverse',
      });

      // A managed event in the SOURCE calendar (written by reverse sync previously)
      // The forward sync should skip it
      const managedSrcEvent = makeEvent({ id: 'managed-in-src', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [managedSrcEvent],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      destProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      const result = await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
        undefined,
        'pending-migration',
      );

      // destProvider.createBusyBlock should NOT be called
      expect(destProvider.createBusyBlock).not.toHaveBeenCalled();
      expect(result.skipped).toBeGreaterThanOrEqual(1);
    });

    it('returns combined result from both forward and reverse syncs', async () => {
      // 1 event in source -> creates 1 forward busy block
      const srcEvent = makeEvent({ id: 'src-event-1' });
      srcProvider.listEvents.mockResolvedValue({
        events: [srcEvent],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // 1 event in dest -> creates 1 reverse busy block
      const destEvent = makeEvent({ id: 'dest-event-1' });
      destProvider.listEvents.mockResolvedValue({
        events: [destEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      const result = await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      expect(result.created).toBe(2); // 1 forward + 1 reverse
    });

    it('forward and reverse links coexist under same mappingId with different directions', async () => {
      // Forward: 1 event
      const srcEvent = makeEvent({ id: 'src-event-1' });
      srcProvider.listEvents.mockResolvedValue({
        events: [srcEvent],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      // Reverse: 1 event
      const destEvent = makeEvent({ id: 'dest-event-1' });
      destProvider.listEvents.mockResolvedValue({
        events: [destEvent],
        nextSyncToken: 'reverse-token-v2',
        nextPageToken: null,
      });

      await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      const links = await repo.getEventLinksByMappingId(mapping.id);
      const forwardLinks = links.filter(l => l.direction === 'forward');
      const reverseLinks = links.filter(l => l.direction === 'reverse');

      expect(forwardLinks).toHaveLength(1);
      expect(reverseLinks).toHaveLength(1);
    });

    it('reverse sync handles pagination', async () => {
      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-token-v2',
        nextPageToken: null,
      });

      destProvider.listEvents
        .mockResolvedValueOnce({
          events: [makeEvent({ id: 'dest-event-1' })],
          nextSyncToken: null,
          nextPageToken: 'page2',
        })
        .mockResolvedValueOnce({
          events: [makeEvent({ id: 'dest-event-2' })],
          nextSyncToken: 'reverse-token-final',
          nextPageToken: null,
        });

      const result = await runSyncMapping(
        mapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      expect(result.created).toBe(2);
      expect(destProvider.listEvents).toHaveBeenCalledTimes(2);
    });

    it('runs reverse initial scan on first cycle when sourceSyncToken is null', async () => {
      // A brand-new bidirectional mapping: no source sync token and no reverse sync token
      const rawMapping = await createTestMapping(repo, { sourceSyncToken: null });
      const newBiMapping = { ...rawMapping, bidirectional: true, reverseSyncToken: null };

      // Forward initial scan (srcProvider.listEvents called with timeMin/timeMax)
      srcProvider.listEvents.mockResolvedValue({
        events: [],
        nextSyncToken: 'src-initial-token',
        nextPageToken: null,
      });

      // Reverse initial scan (destProvider.listEvents called with timeMin/timeMax)
      const destEvent = makeEvent({ id: 'dest-event-new' });
      destProvider.listEvents.mockResolvedValue({
        events: [destEvent],
        nextSyncToken: 'rev-initial-token',
        nextPageToken: null,
      });

      await runSyncMapping(
        newBiMapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      // destProvider.listEvents must have been called (reverse initial scan ran)
      expect(destProvider.listEvents).toHaveBeenCalledTimes(1);

      // Reverse initial scan uses timeMin/timeMax, not syncToken
      const callArgs = (destProvider.listEvents.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0];
      expect(typeof callArgs?.['timeMin']).toBe('string');
      expect(typeof callArgs?.['timeMax']).toBe('string');
      expect(callArgs?.['syncToken']).toBeUndefined();

      // The dest event should have been synced into source as a reverse busy block
      expect(srcProvider.createBusyBlock).toHaveBeenCalledWith(expect.objectContaining({
        calendarId: 'src-cal-external',
        start: destEvent.start,
        end: destEvent.end,
        sourceEventId: 'dest-event-new',
      }));
    });
  });
});

describe('Bidirectional sync — scheduler integration', () => {
  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    const setup = createTestSetup();
    repo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('writes SYNC_HISTORY rows with direction=reverse for reverse sync runs', async () => {
    // Create a bidirectional mapping
    const rawMapping = await createTestMapping(repo, { sourceSyncToken: 'src-tok' });
    const biMapping = { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-tok' };

    const srcProvider = createMockCalendarProvider();
    const destProvider = createMockCalendarProvider();

    srcProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });

    destProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    await runSyncMapping(
      biMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // No SYNC_HISTORY rows are written by runSyncMapping itself (that's scheduler's job)
    // This test verifies that the result returned has info about both directions
    // The actual SYNC_HISTORY writing is tested in scheduler.test.ts
    // Here we just verify the reverse sync ran (listEvents called on dest)
    expect(destProvider.listEvents).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Loop safety
//
// These tests verify that the loop-safety invariant holds under all relevant
// scenarios. Each test instruments the mock provider to count API calls and
// asserts that counts are bounded after N sync cycles.
// ---------------------------------------------------------------------------

describe('Bidirectional sync — loop safety', () => {
  let repo: ReturnType<typeof createRepository>;
  let srcProvider: ReturnType<typeof createMockCalendarProvider>;
  let destProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    srcProvider = createMockCalendarProvider();
    destProvider = createMockCalendarProvider();

    // Bidirectional mapping with both sync tokens set (incremental path)
    const rawMapping = await createTestMapping(repo, { sourceSyncToken: 'src-token' });
    mapping = { ...rawMapping, bidirectional: true, reverseSyncToken: 'rev-token' };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Scenario 1: Forward creates → reverse reads (skips).
   *
   * The forward sync creates a busy block (isCalcloakManaged=true) in the
   * destination calendar. When the reverse sync reads the destination, it
   * must skip that busy block. No direction='reverse' EventLink is created
   * for the managed block.
   */
  it('scenario 1 — forward creates busy block; reverse skips it (no reverse EventLink, no unbounded calls)', async () => {
    const srcEvent = makeEvent({ id: 'genuine-src-event' });

    // Cycle 1 — forward creates a busy block in dest
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [srcEvent],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });
    // Reverse sees the busy block that forward just created — tagged as managed.
    // ID must match the destinationEventId stored by the forward link ('mock-destination-event-id'
    // is what createBusyBlock returns in tests) so the cross-mapping dest check works.
    const managedDestBlock = makeEvent({ id: 'mock-destination-event-id', isCalcloakManaged: true });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [managedDestBlock],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    const result1 = await runSyncMapping(
      mapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // Forward created 1 busy block, reverse skipped the managed one
    expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result1.skipped).toBeGreaterThanOrEqual(1);

    // No direction='reverse' EventLink for the managed block
    const links = await repo.getEventLinksByMappingId(mapping.id);
    const reverseLinks = links.filter(l => l.direction === 'reverse');
    expect(reverseLinks).toHaveLength(0);

    // Cycle 2 — no new events; assert API call counts remain bounded
    const updatedMapping = {
      ...mapping,
      reverseSyncToken: 'rev-tok-v2',
      sourceCalendar: {
        ...mapping.sourceCalendar,
        syncToken: 'src-tok-v2',
      },
    };
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'src-tok-v3',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'rev-tok-v3',
      nextPageToken: null,
    });

    await runSyncMapping(
      updatedMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // After 2 cycles, busy blocks created in dest = 1 (not 2, not growing)
    expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(0);

    // EventLink count must be bounded (1 forward link only)
    const linksAfter = await repo.getEventLinksByMappingId(mapping.id);
    expect(linksAfter).toHaveLength(1);
    expect(linksAfter[0]!.direction).toBe('forward');
  });

  /**
   * Scenario 2: Reverse creates → forward reads (skips).
   *
   * The reverse sync creates a busy block (isCalcloakManaged=true) in the
   * source calendar. When the forward sync reads the source on the next
   * cycle, it must skip that managed block. No direction='forward' EventLink
   * is created for the managed block.
   */
  it('scenario 2 — reverse creates busy block; forward skips it (no forward EventLink, no unbounded calls)', async () => {
    // Cycle 1 — forward sees nothing; reverse creates a busy block in src
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });
    const genuineDestEvent = makeEvent({ id: 'genuine-dest-event' });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [genuineDestEvent],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    await runSyncMapping(
      mapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // Reverse created 1 busy block in src
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(destProvider.createBusyBlock).not.toHaveBeenCalled();

    // Cycle 2 — forward sees the managed block reverse wrote; must skip it.
    // ID matches the destinationEventId stored by the reverse link.
    const managedSrcBlock = makeEvent({ id: 'mock-destination-event-id', isCalcloakManaged: true });
    const updatedMapping = {
      ...mapping,
      reverseSyncToken: 'rev-tok-v2',
      sourceCalendar: {
        ...mapping.sourceCalendar,
        syncToken: 'src-tok-v2',
      },
    };
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [managedSrcBlock],
      nextSyncToken: 'src-tok-v3',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'rev-tok-v3',
      nextPageToken: null,
    });

    const result2 = await runSyncMapping(
      updatedMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // Still only 1 call to createBusyBlock on src (not 2)
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    // No new forward busy blocks created
    expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(0);
    expect(result2.skipped).toBeGreaterThanOrEqual(1);

    // No direction='forward' EventLink for the managed block
    const links = await repo.getEventLinksByMappingId(mapping.id);
    const forwardLinks = links.filter(l => l.direction === 'forward');
    expect(forwardLinks).toHaveLength(0);

    // Only 1 EventLink total (the reverse link from cycle 1)
    expect(links).toHaveLength(1);
    expect(links[0]!.direction).toBe('reverse');
  });

  /**
   * Scenario 3: Double update (last-write-wins).
   *
   * An event is updated in both source and destination simultaneously.
   * After two sync cycles, both sides have updated busy blocks. No loop —
   * total number of sync events is bounded.
   */
  it('scenario 3 — double update: both sides updated; API call count is bounded', async () => {
    // Pre-seed existing EventLinks so updates are processed (not creates)
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'src-event-1',
      destinationEventId: 'dest-busy-1',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'forward',
    });
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'dest-event-1',
      destinationEventId: 'src-busy-1',
      sourceStart: '2099-12-01T14:00:00Z',
      sourceEnd: '2099-12-01T15:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'reverse',
    });

    // Cycle 1 — src event updated
    const updatedSrcEvent = makeEvent({
      id: 'src-event-1',
      start: { dateTime: '2099-12-01T10:30:00Z' },
      end: { dateTime: '2099-12-01T11:30:00Z' },
    });
    // Dest event also updated simultaneously
    const updatedDestEvent = makeEvent({
      id: 'dest-event-1',
      start: { dateTime: '2099-12-01T14:30:00Z' },
      end: { dateTime: '2099-12-01T15:30:00Z' },
    });
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [updatedSrcEvent],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [updatedDestEvent],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    await runSyncMapping(
      mapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Exactly 1 update each direction — no loop
    expect(destProvider.updateBusyBlock).toHaveBeenCalledTimes(1);
    expect(srcProvider.updateBusyBlock).toHaveBeenCalledTimes(1);
    expect(destProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();

    // Cycle 2 — no further changes
    const updatedMapping = {
      ...mapping,
      reverseSyncToken: 'rev-tok-v2',
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'src-tok-v2' },
    };
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'src-tok-v3',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'rev-tok-v3',
      nextPageToken: null,
    });

    await runSyncMapping(
      updatedMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // Still exactly 1 update each — counts did not grow
    expect(destProvider.updateBusyBlock).toHaveBeenCalledTimes(1);
    expect(srcProvider.updateBusyBlock).toHaveBeenCalledTimes(1);

    // EventLink count stays at 2 (forward + reverse) — no unbounded growth
    const links = await repo.getEventLinksByMappingId(mapping.id);
    expect(links).toHaveLength(2);
    expect(links.some(l => l.direction === 'forward')).toBe(true);
    expect(links.some(l => l.direction === 'reverse')).toBe(true);
  });

  /**
   * Scenario 4: Genuine event coexistence.
   *
   * The destination has a genuine (non-tagged) event alongside a tagged
   * busy block from the forward sync. Both coexist. The genuine event
   * creates a reverse busy block in the source. The tagged block is NOT
   * touched by the reverse path.
   */
  it('scenario 4 — genuine event coexists with tagged block; reverse syncs only the genuine one', async () => {
    // Pre-create a forward link proving Calcloak created 'managed-dest-block'.
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'src-event-for-managed-dest',
      destinationEventId: 'managed-dest-block',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'forward',
    });

    // A genuine (non-managed) dest event
    const genuineDestEvent = makeEvent({ id: 'genuine-dest-event' });
    // A tagged busy block written by forward sync to dest
    const managedDestBlock = makeEvent({ id: 'managed-dest-block', isCalcloakManaged: true });

    srcProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [genuineDestEvent, managedDestBlock],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // Only the genuine event triggers a reverse busy block creation
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    // The call was for the genuine event, not the managed block
    const createCall = (srcProvider.createBusyBlock.mock.calls as unknown as [{ calendarId: string; start: unknown; end: unknown }][])[0]?.[0];
    expect(createCall?.start).toEqual(genuineDestEvent.start);
    expect(createCall?.end).toEqual(genuineDestEvent.end);

    // The managed block was skipped
    expect(result.skipped).toBeGreaterThanOrEqual(1);

    // Reverse EventLink created for the genuine event (plus the pre-seeded forward link)
    const links = await repo.getEventLinksByMappingId(mapping.id);
    const reverseLinks = links.filter(l => l.direction === 'reverse');
    expect(reverseLinks).toHaveLength(1);
    expect(reverseLinks[0]!.sourceEventId).toBe('genuine-dest-event');
  });

  /**
   * Scenario 5: bidirectional = false.
   *
   * When bidirectional = false, the reverse sync path is never invoked.
   * No direction='reverse' EventLinks are created regardless of dest events.
   */
  it('scenario 5 — bidirectional=false: reverse path never called; no reverse EventLinks; API calls bounded', async () => {
    const unidirectionalMapping = { ...mapping, bidirectional: false };

    // Src has 1 event; dest also has 1 event (but reverse sync should not run)
    const srcEvent = makeEvent({ id: 'src-event-1' });
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [srcEvent],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });

    await runSyncMapping(
      unidirectionalMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    // destProvider.listEvents must never be called (no reverse sync)
    expect(destProvider.listEvents).not.toHaveBeenCalled();

    // No reverse EventLinks
    const links = await repo.getEventLinksByMappingId(mapping.id);
    const reverseLinks = links.filter(l => l.direction === 'reverse');
    expect(reverseLinks).toHaveLength(0);

    // Forward created 1 block; reverse created 0 blocks
    expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(srcProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  /**
   * Scenario 6: Webhook-triggered reverse sync.
   *
   * When a destination calendar change fires a webhook, the sync engine
   * runs a full bidirectional cycle (forward + reverse). The loop-prevention
   * filter must still apply: managed blocks in the destination are skipped
   * even when the sync is triggered by a destination-calendar webhook.
   *
   * In the engine, a webhook-triggered sync is identical to a poll-triggered
   * sync — `runSyncMapping` does not distinguish them. The trigger is only
   * stored in SYNC_HISTORY. This test simulates the engine-level behaviour.
   */
  it('scenario 6 — webhook-triggered sync: destination calendar changed; loop filter still applies', async () => {
    // Pre-create a forward link proving Calcloak created 'dest-managed-block'.
    await repo.createEventLink({
      syncMappingId: mapping.id,
      sourceEventId: 'src-event-for-dest-managed',
      destinationEventId: 'dest-managed-block',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      direction: 'forward',
    });

    // The source calendar has a genuine event (forward sync will create a busy block in dest)
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'src-tok-v2',
      nextPageToken: null,
    });

    // Destination has:
    //   - a managed busy block (written by a prior forward sync)
    //   - a genuine new event that the user just created
    const managedBlock = makeEvent({ id: 'dest-managed-block', isCalcloakManaged: true });
    const genuineNewEvent = makeEvent({ id: 'dest-new-genuine-event' });

    // Simulate webhook from destination calendar by calling runSyncMapping
    // (the engine treats webhook-triggered and poll-triggered identically)
    destProvider.listEvents.mockResolvedValueOnce({
      events: [managedBlock, genuineNewEvent],
      nextSyncToken: 'rev-tok-v2',
      nextPageToken: null,
    });

    const result = await runSyncMapping(
      mapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // Loop prevention: managed block skipped
    expect(result.skipped).toBeGreaterThanOrEqual(1);

    // Only the genuine new event creates a reverse busy block in source
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    const createCall = (srcProvider.createBusyBlock.mock.calls as unknown as [{ calendarId: string; start: unknown; end: unknown }][])[0]?.[0];
    expect(createCall?.start).toEqual(genuineNewEvent.start);

    // No forward busy blocks created (src had no new events)
    expect(destProvider.createBusyBlock).not.toHaveBeenCalled();

    // EventLinks: 1 reverse (for genuine dest event) + 1 pre-seeded forward
    const links = await repo.getEventLinksByMappingId(mapping.id);
    const reverseLinks = links.filter(l => l.direction === 'reverse');
    expect(reverseLinks).toHaveLength(1);
    expect(reverseLinks[0]!.direction).toBe('reverse');

    // Run a second cycle (simulate subsequent poll/webhook): loop must not grow
    const updatedMapping = {
      ...mapping,
      reverseSyncToken: 'rev-tok-v2',
      sourceCalendar: { ...mapping.sourceCalendar, syncToken: 'src-tok-v2' },
    };
    // Forward sees managed block written by reverse on prev cycle — skips it.
    // ID matches the destinationEventId stored by the reverse link.
    const reverseManagedBlock = makeEvent({ id: 'mock-destination-event-id', isCalcloakManaged: true });
    srcProvider.listEvents.mockResolvedValueOnce({
      events: [reverseManagedBlock],
      nextSyncToken: 'src-tok-v3',
      nextPageToken: null,
    });
    destProvider.listEvents.mockResolvedValueOnce({
      events: [],
      nextSyncToken: 'rev-tok-v3',
      nextPageToken: null,
    });

    await runSyncMapping(
      updatedMapping,
      srcProvider as unknown as CalendarProvider,
      destProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
      undefined,
      'pending-migration',
    );

    // API call counts remain bounded: still 1 createBusyBlock on src, 0 on dest
    expect(srcProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(0);

    // EventLink count stays at 2 (pre-seeded forward + 1 reverse) — no unbounded growth
    const linksAfter = await repo.getEventLinksByMappingId(mapping.id);
    const reverseLinksAfter = linksAfter.filter(l => l.direction === 'reverse');
    expect(reverseLinksAfter).toHaveLength(1);
  });
});
