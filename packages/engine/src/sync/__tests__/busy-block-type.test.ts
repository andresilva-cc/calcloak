import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runInitialSync, runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('busyBlockType threading', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let baseMapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    vi.useFakeTimers();
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();

    const rawMapping = await createTestMapping(repo);
    // Clear syncToken so initial-sync path is used
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    baseMapping = { ...rawMapping, sourceCalendar: freshSrc };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ─── initial sync path ────────────────────────────────────────────────────

  describe('runInitialSync', () => {
    it('passes busyBlockType=outOfOffice to createBusyBlock during initial sync', async () => {
      const oooMapping: SyncMappingWithCalendars = {
        ...baseMapping,
        busyBlockType: 'outOfOffice',
      };

      const event = makeEvent({ id: 'evt-1' });
      mockProvider.listEvents.mockResolvedValue({
        events: [event],
        nextSyncToken: 'tok',
        nextPageToken: null,
      });
      mockProvider.createBusyBlock.mockResolvedValue('dst-1');

      await runInitialSync(
        oooMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
        makeDefaultConfig(),
        new Date(),
      );

      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('outOfOffice');
    });

    it('passes busyBlockType=focusTime to createBusyBlock during initial sync', async () => {
      const focusMapping: SyncMappingWithCalendars = {
        ...baseMapping,
        busyBlockType: 'focusTime',
      };

      const event = makeEvent({ id: 'evt-2' });
      mockProvider.listEvents.mockResolvedValue({
        events: [event],
        nextSyncToken: 'tok',
        nextPageToken: null,
      });
      mockProvider.createBusyBlock.mockResolvedValue('dst-2');

      await runInitialSync(
        focusMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
        makeDefaultConfig(),
        new Date(),
      );

      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('focusTime');
    });

    it('passes busyBlockType=default (no override) when mapping has default type', async () => {
      const event = makeEvent({ id: 'evt-3' });
      mockProvider.listEvents.mockResolvedValue({
        events: [event],
        nextSyncToken: 'tok',
        nextPageToken: null,
      });
      mockProvider.createBusyBlock.mockResolvedValue('dst-3');

      await runInitialSync(
        baseMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
        makeDefaultConfig(),
        new Date(),
      );

      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('default');
    });
  });

  // ─── incremental sync path ────────────────────────────────────────────────

  describe('runSyncMapping — incremental (new event)', () => {
    it('passes busyBlockType=outOfOffice to createBusyBlock on incremental create', async () => {
      // Give the calendar a sync token so we take the incremental path
      await repo.updateCalendarSyncToken(baseMapping.sourceCalendar.id, 'existing-sync-token');
      const syncedSrc = (await repo.getCalendarById(baseMapping.sourceCalendar.id))!;
      const oooMapping: SyncMappingWithCalendars = {
        ...baseMapping,
        sourceCalendar: syncedSrc,
        busyBlockType: 'outOfOffice',
      };

      const newEvent = makeEvent({ id: 'new-evt', isCalcloakManaged: false });
      mockProvider.listEvents.mockResolvedValue({
        events: [newEvent],
        nextSyncToken: 'new-tok',
        nextPageToken: null,
      });
      mockProvider.createBusyBlock.mockResolvedValue('dst-new');

      await runSyncMapping(
        oooMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('outOfOffice');
    });
  });

  // ─── bidirectional reverse path ───────────────────────────────────────────

  describe('runSyncMapping — bidirectional reverse (new event)', () => {
    it('passes busyBlockType=outOfOffice to createBusyBlock on reverse incremental create', async () => {
      // Forward source calendar needs a syncToken to take the incremental path
      await repo.updateCalendarSyncToken(baseMapping.sourceCalendar.id, 'fwd-sync-token');
      const syncedSrc = (await repo.getCalendarById(baseMapping.sourceCalendar.id))!;

      // Reverse sync token must also be non-null to trigger the incremental reverse path
      await repo.updateSyncMappingReverseSyncToken(baseMapping.id, 'rev-sync-token');
      const updatedMapping = await repo.getSyncMappingById(baseMapping.id);

      const oooMapping: SyncMappingWithCalendars = {
        ...baseMapping,
        ...updatedMapping,
        sourceCalendar: syncedSrc,
        destinationCalendar: baseMapping.destinationCalendar,
        bidirectional: true,
        busyBlockType: 'outOfOffice',
      };

      // Forward direction: no events (empty delta)
      // Reverse direction: one new event from the destination calendar
      const reverseEvent = makeEvent({ id: 'rev-evt-1', isCalcloakManaged: false });
      mockProvider.listEvents
        .mockResolvedValueOnce({ events: [], nextSyncToken: 'fwd-tok-2', nextPageToken: null })
        .mockResolvedValueOnce({ events: [reverseEvent], nextSyncToken: 'rev-tok-2', nextPageToken: null });
      mockProvider.createBusyBlock.mockResolvedValue('rev-dst-1');

      await runSyncMapping(
        oooMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      );

      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('outOfOffice');
    });
  });

  // ─── restore path (existing link, destination block missing from listManagedEvents) ──

  describe('restore path', () => {
    it('passes busyBlockType=outOfOffice to createBusyBlock on restore during initial sync', async () => {
      // Pre-existing link pointing to a block that is no longer returned by listManagedEvents
      await repo.createEventLink({
        syncMappingId: baseMapping.id,
        sourceEventId: 'evt-restore',
        destinationEventId: 'dst-gone',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });

      const oooMapping: SyncMappingWithCalendars = {
        ...baseMapping,
        busyBlockType: 'outOfOffice',
      };

      // Source still has the event
      const event = makeEvent({
        id: 'evt-restore',
        start: { dateTime: '2099-12-01T10:00:00Z' },
        end: { dateTime: '2099-12-01T11:00:00Z' },
        isCalcloakManaged: false,
      });
      mockProvider.listEvents.mockResolvedValue({
        events: [event],
        nextSyncToken: 'tok',
        nextPageToken: null,
      });
      // listManagedEvents returns empty — destination block is missing → restore path triggered
      mockProvider.listManagedEvents.mockResolvedValue([]);
      mockProvider.createBusyBlock.mockResolvedValue('dst-restored');

      const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
      await runInitialSync(
        oooMapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        result,
        makeDefaultConfig(),
        new Date(),
      );

      expect(result.restored).toBe(1);
      expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
      const arg = (mockProvider.createBusyBlock.mock.calls as unknown as Array<[{ busyBlockType?: string }]>)[0]?.[0];
      expect(arg?.busyBlockType).toBe('outOfOffice');
    });
  });
});
