import { beforeEach, describe, expect, it } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { syncMappingCreatePass } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('syncMappingCreatePass — transparency handling', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('skips transparent events when sync_free_events is false', async () => {
    const transparentEvent = makeEvent({
      id: 'transparent-1',
      transparency: 'transparent',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [transparentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: false }),
    );

    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('creates busy blocks for transparent events when sync_free_events is true', async () => {
    const transparentEvent = makeEvent({
      id: 'transparent-1',
      transparency: 'transparent',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [transparentEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: true }),
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  it('always creates busy blocks for opaque events regardless of sync_free_events', async () => {
    const opaqueEvent = makeEvent({
      id: 'opaque-1',
      transparency: 'opaque',
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [opaqueEvent],
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    // With sync_free_events = false
    const result1 = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig({ sync_free_events: false }),
    );

    expect(result1.created).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(1);
  });

  it('creates busy blocks for all events when sync_free_events is true', async () => {
    const events = [
      makeEvent({ id: 'opaque-1', transparency: 'opaque' }),
      makeEvent({ id: 'transparent-1', transparency: 'transparent' }),
      makeEvent({ id: 'opaque-2', transparency: 'opaque' }),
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
      makeDefaultConfig({ sync_free_events: true }),
    );

    expect(result.created).toBe(3);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(3);
  });

  it('skips only transparent events when sync_free_events is false in a mixed batch', async () => {
    const events = [
      makeEvent({ id: 'opaque-1', transparency: 'opaque' }),
      makeEvent({ id: 'transparent-1', transparency: 'transparent' }),
      makeEvent({ id: 'opaque-2', transparency: 'opaque' }),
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
      makeDefaultConfig({ sync_free_events: false }),
    );

    expect(result.created).toBe(2);
    expect(result.skipped).toBe(1);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(2);
  });
});
